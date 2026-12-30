import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { evaluateStoreEligibility } from "@/lib/storeEligibility";
import { TABLE_QUERY_PARAM, normalizeTableCode } from "@/lib/tableOrder";
import { findTableByPublicCode } from "@/lib/tableOrderLookup";
import {
  IN_PROGRESS_ORDER_STATUSES,
  belongsToTableSession,
} from "@/lib/tableSession";
import {
  normalizeOrderStatus,
  type PublicTableOrder,
  type PublicTableOrderItem,
} from "@/lib/types";
import { normalizeProductUnit, normalizeQuantity } from "@/lib/units";

/**
 * GET /api/tables/public/orders?slug=<slug>&code=<codigo>
 * (aceita também `?establishment_id=<uuid>&code=…` e `?mesa=` como alias)
 *
 * Resumo PÚBLICO e SOMENTE LEITURA da comanda da mesa — "o que já foi pedido
 * nesta mesa". Sem sessão, sem dados do painel.
 *
 * Regras (as mesmas do salão, ver `lib/tableSession.ts`):
 *  - a loja precisa estar no ar (`evaluateStoreEligibility`);
 *  - a mesa precisa pertencer à loja (validada pelo código do QR Code);
 *  - entram os pedidos em produção (`pendente`, `preparando`, `entrega`) e os
 *    já entregues (`finalizado`) lançados nesta sessão;
 *  - pedidos cancelados e os de sessões anteriores ficam de fora.
 *
 * O payload é o mínimo para o cliente acompanhar o próprio consumo: status,
 * horário, total e itens (nome, quantidade, adicionais e observação). Nada de
 * telefone/endereço, forma de pagamento ou ids internos de produto.
 *
 * Erros: 400 (parâmetros/migração pendente), 403 (loja fora do ar),
 * 404 (loja/mesa inexistente), 409 (conta da mesa já pedida).
 */

/** UUID canônico — valida o `establishment_id` opcional. */
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Colunas da loja necessárias para a regra de visibilidade pública. */
const STORE_FIELDS = "id, name, slug, status, subscription_status";

/** Colunas do pedido usadas no resumo (sem telefone/endereço/pagamento). */
const ORDER_FIELDS = "id, status, created_at, total, items";

/** Linha de `orders` consumida pelo resumo público. */
interface PublicOrderRow {
  id?: string | null;
  status?: string | null;
  created_at?: string | null;
  total?: number | string | null;
  items?: unknown;
}

/** Item bruto de `orders.items` (jsonb). */
interface OrderItemRow {
  name?: unknown;
  quantity?: unknown;
  unit_type?: unknown;
  line_total?: unknown;
  addons?: unknown;
  notes?: unknown;
}

/** Arredonda valores monetários para 2 casas (mesma regra do painel). */
function round(value: number): number {
  return Number(value.toFixed(2));
}

/** Converte um valor desconhecido em número finito (ou `fallback`). */
function toNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed)
    ? parsed
    : fallback;
}

/** Nomes dos adicionais gravados em `orders.items[].addons`. */
function addonNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return "";
      const name = (entry as { name?: unknown }).name;
      return typeof name === "string" ? name.trim() : "";
    })
    .filter((name) => name.length > 0);
}

/** Normaliza os itens do pedido para o formato público. */
function toPublicItems(value: unknown): PublicTableOrderItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as OrderItemRow;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) return [];
    // Unidade gravada no pedido (pedidos antigos → `un`); a quantidade é
    // decimal para peso/volume e inteira apenas em `un`.
    const unitType = normalizeProductUnit(item.unit_type);
    const quantity = normalizeQuantity(item.quantity, unitType) ?? 1;
    const notes = typeof item.notes === "string" ? item.notes.trim() : "";
    return [
      {
        name,
        quantity,
        unit_type: unitType,
        line_total: round(Math.max(0, toNumber(item.line_total))),
        addons: addonNames(item.addons),
        notes: notes || null,
      },
    ];
  });
}

/** Compara duas datas ISO em ordem crescente (lançamentos na comanda). */
function compareCreatedAt(a: PublicOrderRow, b: PublicOrderRow): number {
  const left = Date.parse(a.created_at ?? "");
  const right = Date.parse(b.created_at ?? "");
  if (Number.isNaN(left) || Number.isNaN(right)) return 0;
  return left - right;
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = normalizeTableCode(
    params.get("code") ?? params.get(TABLE_QUERY_PARAM) ?? ""
  );
  const slug = (params.get("slug") ?? "").trim();
  const establishmentIdParam = (params.get("establishment_id") ?? "").trim();

  if (!code) {
    return NextResponse.json(
      { error: "Informe o código da mesa (parâmetro code)." },
      { status: 400 }
    );
  }
  if (!slug && !UUID_REGEX.test(establishmentIdParam)) {
    return NextResponse.json(
      { error: "Informe a loja (slug) para consultar os pedidos da mesa." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  const { data: store, error: storeError } = slug
    ? await adminClient
        .from("establishments")
        .select(STORE_FIELDS)
        .ilike("slug", slug)
        .maybeSingle()
    : await adminClient
        .from("establishments")
        .select(STORE_FIELDS)
        .eq("id", establishmentIdParam)
        .maybeSingle();

  if (storeError) {
    return NextResponse.json(
      { error: "Falha ao consultar o estabelecimento." },
      { status: 400 }
    );
  }
  if (!store || !(store as { id?: string | null }).id) {
    return NextResponse.json(
      { error: "Estabelecimento não encontrado." },
      { status: 404 }
    );
  }

  const storeRow = store as {
    id: string;
    status?: string | null;
    subscription_status?: string | null;
    trial_ends_at?: string | null;
    subscription_expires_at?: string | null;
    payment_due_date?: string | null;
  };

  if (!evaluateStoreEligibility(storeRow).isEligible) {
    return NextResponse.json(
      { error: "Esta loja não está aceitando pedidos no momento." },
      { status: 403 }
    );
  }

  const found = await findTableByPublicCode(adminClient, storeRow.id, code);
  if (!found.ok) {
    return NextResponse.json({ error: found.error }, { status: found.status });
  }

  const table = found.table;

  // ---- Comanda da sessão (mesma regra de `app/api/tables/session`) ----------
  // 1) Pedidos em produção: sempre fazem parte da conta da mesa.
  const { data: inProgress, error: inProgressError } = await adminClient
    .from("orders")
    .select(ORDER_FIELDS)
    .eq("table_id", table.id)
    .in("status", [...IN_PROGRESS_ORDER_STATUSES]);

  if (inProgressError) {
    const message = inProgressError.message ?? "";
    if (/does not exist|could not find|schema cache/i.test(message)) {
      return NextResponse.json(
        {
          error:
            "Pedidos de mesa indisponíveis: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase.",
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: message || "Falha ao carregar os pedidos da mesa." },
      { status: 400 }
    );
  }

  // 2) Pedidos já entregues (`finalizado`) lançados nesta sessão: continuam na
  //    comanda até o "Fechar conta" (a comparação é feita no banco).
  let delivered: PublicOrderRow[] = [];
  if (table.session_started_at) {
    const { data: deliveredRows, error: deliveredError } = await adminClient
      .from("orders")
      .select(ORDER_FIELDS)
      .eq("table_id", table.id)
      .eq("status", "finalizado")
      .gte("created_at", table.session_started_at);

    if (deliveredError) {
      return NextResponse.json(
        {
          error:
            deliveredError.message || "Falha ao carregar os pedidos da mesa.",
        },
        { status: 400 }
      );
    }
    delivered = (deliveredRows ?? []) as PublicOrderRow[];
  }

  const rows = [...((inProgress ?? []) as PublicOrderRow[]), ...delivered]
    // Cancelados e entregues de sessões anteriores ficam fora da comanda.
    .filter((order) => belongsToTableSession(order, table.session_started_at))
    .sort(compareCreatedAt);

  const orders: PublicTableOrder[] = rows.flatMap((row) => {
    const status = normalizeOrderStatus(row.status);
    if (!row.id || !status) return [];
    return [
      {
        id: row.id,
        status,
        created_at: row.created_at ?? new Date(0).toISOString(),
        total: round(Math.max(0, toNumber(row.total))),
        items: toPublicItems(row.items),
      },
    ];
  });

  const total = round(orders.reduce((sum, order) => sum + order.total, 0));

  return NextResponse.json(
    {
      table: {
        id: table.id,
        // Código estável para o link (o mesmo que está no QR Code).
        code: table.public_code?.trim() || code,
        label: table.label,
      },
      orders,
      orders_count: orders.length,
      total,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
