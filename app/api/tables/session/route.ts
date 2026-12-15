import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
} from "@/lib/supabase/menuGuard";
import {
  IN_PROGRESS_ORDER_STATUSES,
  belongsToTableSession,
} from "@/lib/tableSession";

/**
 * GET /api/tables/session?table_id=…&establishment_id=…
 *
 * Devolve a comanda aberta de uma mesa, em ordem de lançamento, com itens e
 * totais. Entram os pedidos em produção (`pendente`, `preparando`, `entrega`) e
 * também os já **entregues** (`finalizado`) lançados nesta sessão — no salão o
 * cliente continua na mesa e pode pedir mais até fechar a conta, então o
 * pedido servido continua na comanda e somando no total
 * (`lib/tableSession.ts`). Pedidos cancelados e os de sessões anteriores da
 * mesa ficam de fora.
 *
 * Usado pelo painel de Mesas (`/painel/mesas`) para mostrar o consumo da
 * sessão e o total a fechar. O fechamento em si é
 * `PUT /api/tables { action: "close" }`, que finaliza esses pedidos e libera a
 * mesa.
 */

/** Linha de `orders` consumida pelo resumo da comanda. */
interface SessionOrderRow {
  id?: string;
  status?: string | null;
  created_at?: string | null;
  total?: number | string | null;
  payment_status?: string | null;
}

/** Compara duas datas ISO em ordem crescente (lançamentos na comanda). */
function compareCreatedAt(a: SessionOrderRow, b: SessionOrderRow): number {
  const left = Date.parse(a.created_at ?? "");
  const right = Date.parse(b.created_at ?? "");
  if (Number.isNaN(left) || Number.isNaN(right)) return 0;
  return left - right;
}

export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const params = new URL(request.url).searchParams;
  const tableId = (params.get("table_id") ?? "").trim();
  if (!tableId) {
    return NextResponse.json(
      { error: "Informe a mesa (table_id)." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();
  const { data: table, error: tableError } = await adminClient
    .from("restaurant_tables")
    .select("id, establishment_id, label, status, session_started_at")
    .eq("id", tableId)
    .maybeSingle();

  if (tableError) {
    if (/does not exist|could not find|schema cache/i.test(tableError.message ?? "")) {
      return NextResponse.json(
        {
          error:
            "Recurso de mesas indisponível: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase.",
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: tableError.message ?? "Falha ao carregar a mesa." },
      { status: 400 }
    );
  }
  if (!table) {
    return NextResponse.json({ error: "Mesa não encontrada." }, { status: 404 });
  }

  const tableRow = table as {
    establishment_id: string;
    session_started_at: string | null;
  };

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    tableRow.establishment_id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso às mesas deste estabelecimento." },
      { status: 403 }
    );
  }

  // ---- Comanda da sessão ---------------------------------------------------
  // 1) Pedidos em produção: sempre fazem parte da conta da mesa.
  const { data: inProgress, error: inProgressError } = await adminClient
    .from("orders")
    .select("*")
    .eq("table_id", tableId)
    .in("status", [...IN_PROGRESS_ORDER_STATUSES]);

  if (inProgressError) {
    return NextResponse.json(
      { error: inProgressError.message ?? "Falha ao carregar os pedidos da mesa." },
      { status: 400 }
    );
  }

  // 2) Pedidos já entregues na mesa (`Concluídos / Entregues` no Kanban) que
  //    foram lançados nesta sessão: continuam na comanda e no total até o
  //    "Fechar conta". A comparação com `session_started_at` é feita no banco.
  let delivered: SessionOrderRow[] = [];
  if (tableRow.session_started_at) {
    const { data: deliveredRows, error: deliveredError } = await adminClient
      .from("orders")
      .select("*")
      .eq("table_id", tableId)
      .eq("status", "finalizado")
      .gte("created_at", tableRow.session_started_at);

    if (deliveredError) {
      return NextResponse.json(
        {
          error:
            deliveredError.message ?? "Falha ao carregar os pedidos da mesa.",
        },
        { status: 400 }
      );
    }
    delivered = (deliveredRows ?? []) as SessionOrderRow[];
  }

  const list = (
    [...((inProgress ?? []) as SessionOrderRow[]), ...delivered]
      // Cancelados e entregues de sessões anteriores ficam fora da comanda.
      .filter((order) => belongsToTableSession(order, tableRow.session_started_at))
      .sort(compareCreatedAt)
  );

  const round = (value: number) => Number(value.toFixed(2));

  const total = round(
    list.reduce((sum, order) => sum + (Number(order.total) || 0), 0)
  );

  // Pagamentos parciais por item/valor (`table_session_payments`, migração
  // 20261207000001). Tolerante a bases sem a migração: sem ela a comanda
  // continua funcionando só com a marcação manual de pedidos pagos.
  interface PartialRow {
    order_id: string;
    item_index: number | null;
    quantity: number | null;
    amount: number | string | null;
  }
  const orderIds = list.map((order) => order.id);
  let partialRows: PartialRow[] = [];
  if (orderIds.length > 0) {
    const { data: partialData, error: partialError } = await adminClient
      .from("table_session_payments")
      .select("order_id, item_index, quantity, amount")
      .eq("table_id", tableId)
      .in("order_id", orderIds);
    if (!partialError) partialRows = (partialData ?? []) as PartialRow[];
  }

  const isPaidOrder = (order: SessionOrderRow) =>
    (order.payment_status ?? "").trim().toLowerCase() === "pago";

  const paidTotal = round(
    list.reduce((sum, order) => {
      const orderTotal = Number(order.total) || 0;
      if (isPaidOrder(order)) return sum + orderTotal;
      const partialSum = partialRows
        .filter((row) => row.order_id === order.id)
        .reduce((acc, row) => acc + (Number(row.amount) || 0), 0);
      return sum + Math.min(orderTotal, partialSum);
    }, 0)
  );

  return NextResponse.json(
    {
      table,
      orders: list,
      open_orders: list.length,
      open_total: total,
      // `payment_status` é marcado manualmente na comanda (PATCH
      // /api/tables/orders) e pagamentos parciais ficam em
      // `table_session_payments`: o resumo separa o que já foi recebido do que
      // falta.
      paid_total: paidTotal,
      unpaid_total: round(Math.max(0, total - paidTotal)),
      item_payments: partialRows.map((row) => ({
        order_id: row.order_id,
        item_index: row.item_index,
        quantity: Number(row.quantity) || 0,
        amount: Number(row.amount) || 0,
      })),
    },
    { status: 200 }
  );
}
