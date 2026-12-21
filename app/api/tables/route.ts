import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  fetchOpenCashRegister,
  recordCashSaleMovements,
} from "@/lib/cashRegister";
import { normalizeInStorePaymentMethod } from "@/lib/paymentLabels";
import { roundCurrency } from "@/lib/pdv";
import { generateTablePublicCode } from "@/lib/tableOrder";
import {
  IN_PROGRESS_ORDER_STATUSES,
  belongsToTableSession,
} from "@/lib/tableSession";
import { WAITER_MODE_COOKIE, isWaiterModeActive } from "@/lib/waiterMode";
import type { CashSaleEntry, RestaurantTable } from "@/lib/types";


/**
 * CRUD das MESAS DO SALÃO (`public.restaurant_tables`, migração
 * 20261202000001).
 *
 * GET    /api/tables?establishment_id=… → mesas + resumo da sessão aberta
 * POST   /api/tables                    → cria 1 mesa ou gera várias em lote
 * PUT    /api/tables                    → renomeia/reordena OU muda a sessão
 * DELETE /api/tables?id=…               → exclui uma mesa livre
 *
 * Regras de autorização: idênticas às do cardápio (`lib/supabase/menuGuard`) —
 * sessão válida + dono do estabelecimento (ou `super_admin`). A escrita usa
 * service role, então esta rota é o único caminho de gravação (as políticas RLS
 * da tabela liberam apenas leitura).
 *
 * Sessão da mesa: `livre` (sem pedidos abertos), `ocupada` (pedido lançado) e
 * `fechando` (conta pedida). A **comanda da sessão** soma os pedidos em
 * produção (`pendente`, `preparando`, `entrega`) e também os já **entregues**
 * (`finalizado`) lançados desde a abertura da mesa — no salão o cliente continua
 * sentado e pode pedir mais até fechar a conta (`lib/tableSession.ts`).
 * Cancelados e pedidos de sessões anteriores ficam de fora. O fechamento da
 * conta recebe a forma de pagamento escolhida no caixa (`payment_method`) e a
 * grava nos pedidos que ainda estavam pendentes — os já quitados na comanda
 * preservam a sua (conta dividida).
 *
 * **Modo garçom** (`lib/waiterMode.ts`): o aparelho do salão pode lançar
 * pedido, marcar pagamento e fechar conta, mas **não** cria, renomeia nem
 * exclui mesas — o cadastro é do responsável pela loja.
 */

/** Limite do gerador de mesas em lote (evita payloads abusivos). */
const MAX_GENERATE = 100;

/** Tamanho máximo do rótulo da mesa (aparece no Kanban, cupom e WhatsApp). */
const MAX_LABEL_LENGTH = 40;

/** Resumo da sessão aberta agregado por mesa. */
interface TableSessionSummary {
  count: number;
  total: number;
  /** Pedidos já quitados na comanda. */
  paidCount: number;
  /** Total em R$ já recebido. */
  paidTotal: number;
}

/** Normaliza o rótulo digitado (remove espaços extras nas pontas e no meio). */
function normalizeLabel(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

/** `true` quando o erro é de "tabela/coluna não existe" (migração ausente). */
function isMissingSchemaError(message: string): boolean {
  return /does not exist|could not find|schema cache/i.test(message);
}

/** `true` quando o erro é de rótulo duplicado (índice único por loja). */
function isDuplicateLabel(error: { code?: string } | null | undefined): boolean {
  return error?.code === "23505";
}

/**
 * `true` quando o erro é da coluna `public_code` (migração 20261203000001
 * pendente). Nesse caso a mesa é criada sem o código do QR e o link cai para o
 * `id` até a migração ser executada.
 */
function isMissingPublicCodeColumn(message: string): boolean {
  return /public_code/i.test(message) && isMissingSchemaError(message);
}

/** `true` quando o 23505 é do código público sorteado (colisão improvável). */
function isDuplicatePublicCode(
  error: { code?: string; message?: string } | null | undefined
): boolean {
  return error?.code === "23505" && /public_code/i.test(error.message ?? "");
}

/** Próxima ordem de exibição (maior `sort_order` atual + 1). */
function nextSortOrder(rows: Array<{ sort_order?: number | null }>): number {
  return (
    rows.reduce((max, row) => Math.max(max, Number(row.sort_order) || 0), 0) + 1
  );
}

/** Erro padrão quando a migração 20261202000001 ainda não foi executada. */
function missingSchemaResponse() {
  return NextResponse.json(
    {
      error:
        "Recurso de mesas indisponível: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase.",
    },
    { status: 400 }
  );
}

/**
 * `true` quando a requisição vem do aparelho em MODO GARÇOM.
 *
 * Lido do cookie httpOnly gravado por `POST /api/waiter/session`. O garçom
 * opera o salão (lançar, quitar, fechar conta), mas o **cadastro** de mesas
 * continua sendo tarefa do responsável pela loja.
 */
async function isWaiterSession(): Promise<boolean> {
  const cookieStore = await cookies();
  return isWaiterModeActive(cookieStore.get(WAITER_MODE_COOKIE)?.value);
}

/** Resposta padrão quando o modo garçom tenta mexer no cadastro de mesas. */
function waiterCadastroResponse() {
  return NextResponse.json(
    {
      error:
        "Modo garçom: criar, renomear ou excluir mesas é feito pelo responsável da loja.",
    },
    { status: 403 }
  );
}

/**
 * Carrega a mesa por id e valida o acesso do usuário logado.
 * Retorna `{ table }` ou `{ response }` com o erro HTTP correspondente.
 */
async function loadTable(
  id: string,
  userId: string,
  isSuperAdmin: boolean
): Promise<{ table: RestaurantTable } | { response: NextResponse }> {
  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("restaurant_tables")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) {
    if (isMissingSchemaError(error.message ?? "")) {
      return { response: missingSchemaResponse() };
    }
    return {
      response: NextResponse.json(
        { error: error.message ?? "Falha ao carregar a mesa." },
        { status: 400 }
      ),
    };
  }
  if (!data) {
    return {
      response: NextResponse.json(
        { error: "Mesa não encontrada." },
        { status: 404 }
      ),
    };
  }

  const table = data as RestaurantTable;
  const allowed = await canManageEstablishment(
    userId,
    isSuperAdmin,
    table.establishment_id
  );
  if (!allowed) {
    return {
      response: NextResponse.json(
        { error: "Você não tem acesso às mesas deste estabelecimento." },
        { status: 403 }
      ),
    };
  }

  return { table };
}

/**
 * GET /api/tables?establishment_id=…
 *
 * Lista as mesas da loja em ordem de exibição, cada uma com o resumo da sessão
 * aberta (`open_orders` = pedidos da comanda, `open_total` = total em R$). O
 * cálculo é feito em memória a partir dos pedidos vinculados a mesas: a
 * quantidade de mesas e de pedidos simultâneos é pequena e isso evita uma view
 * adicional no banco.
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
      { error: "Você não tem acesso às mesas deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("restaurant_tables")
    .select("*")
    .eq("establishment_id", establishmentId)
    .order("sort_order", { ascending: true })
    .order("label", { ascending: true });

  if (error) {
    if (isMissingSchemaError(error.message ?? "")) return missingSchemaResponse();
    return NextResponse.json(
      { error: error.message ?? "Falha ao carregar as mesas." },
      { status: 400 }
    );
  }

  const tables = (data ?? []) as RestaurantTable[];

  // ---- Resumo da comanda de cada mesa --------------------------------------
  // Entram os pedidos em produção e os já entregues (`finalizado`) lançados
  // nesta sessão — o cliente segue na mesa e o consumo continua somando até o
  // "Fechar conta" (regra central em `lib/tableSession.ts`).
  type SummaryRow = {
    id?: string | null;
    table_id?: string | null;
    status?: string | null;
    created_at?: string | null;
    total?: number | string | null;
    payment_status?: string | null;
  };

  const ordersQuery = (fields: string) =>
    adminClient
      .from("orders")
      .select(fields)
      .eq("establishment_id", establishmentId)
      .not("table_id", "is", null);

  // `payment_status` é opcional na consulta (coluna ausente em bases antigas):
  // sem ela o resumo continua com os totais, apenas sem separar o que foi pago.
  const fetchRows = async (
    build: (
      fields: string
    ) => PromiseLike<{
      data: unknown;
      error: { message?: string } | null;
    }>
  ): Promise<SummaryRow[]> => {
    const full = await build(
      "id, table_id, status, created_at, total, payment_status"
    );
    if (!full.error) return (full.data ?? []) as SummaryRow[];
    if (!/payment_status/i.test(full.error.message ?? "")) return [];

    const fallback = await build("id, table_id, status, created_at, total");
    if (fallback.error) return [];
    return (fallback.data ?? []) as SummaryRow[];
  };

  const inProgressRows = await fetchRows((fields) =>
    ordersQuery(fields).in("status", [...IN_PROGRESS_ORDER_STATUSES])
  );

  // Pedidos já entregues: só os lançados depois da abertura da mesa ocupada
  // mais antiga (evita varrer todo o histórico de salão da loja).
  const earliestSessionStart = tables.reduce<string | null>(
    (earliest, table) => {
      const startedAt = table.session_started_at;
      if (!startedAt) return earliest;
      if (!earliest) return startedAt;
      return startedAt < earliest ? startedAt : earliest;
    },
    null
  );

  const deliveredRows = earliestSessionStart
    ? await fetchRows((fields) =>
        ordersQuery(fields)
          .eq("status", "finalizado")
          .gte("created_at", earliestSessionStart)
      )
    : [];

  const sessionStartedAtByTable = new Map(
    tables.map((table) => [table.id, table.session_started_at])
  );

  // Cancelados e entregues de sessões anteriores ficam fora do total.
  const sessionRows = [...inProgressRows, ...deliveredRows].filter((row) => {
    const tableId = typeof row.table_id === "string" ? row.table_id : "";
    if (!tableId) return false;
    return belongsToTableSession(
      row,
      sessionStartedAtByTable.get(tableId) ?? null
    );
  });

  // Pagamentos parciais já recebidos (`table_session_payments`, migração
  // 20261207000001): abatem o "a receber" da mesa no card do PDV/Mesas. A
  // consulta é tolerante a bases sem a migração — sem ela o resumo continua
  // igual ao de antes (só `payment_status = pago` conta como recebido).
  const partialPaidByOrder = new Map<string, number>();
  const orderIds = sessionRows
    .map((row) => (typeof row.id === "string" ? row.id : ""))
    .filter((id) => id.length > 0);
  if (orderIds.length > 0) {
    const { data: partialData, error: partialError } = await adminClient
      .from("table_session_payments")
      .select("order_id, amount")
      .in("order_id", orderIds);
    if (!partialError) {
      for (const row of (partialData ?? []) as Array<{
        order_id?: string | null;
        amount?: number | string | null;
      }>) {
        const orderId = typeof row.order_id === "string" ? row.order_id : "";
        if (!orderId) continue;
        partialPaidByOrder.set(
          orderId,
          roundCurrency(
            (partialPaidByOrder.get(orderId) ?? 0) + (Number(row.amount) || 0)
          )
        );
      }
    }
  }

  const summary = new Map<string, TableSessionSummary>();
  for (const row of sessionRows) {
    const tableId = typeof row.table_id === "string" ? row.table_id : "";
    if (!tableId) continue;
    const orderId = typeof row.id === "string" ? row.id : "";
    const value = Number(row.total) || 0;
    const isPaidOrder = row.payment_status === "pago";
    // Pedido marcado como pago vale o total; nos demais entra o que já foi
    // recebido nos pagamentos parciais, limitado ao total do pedido.
    const partialPaid = Math.min(
      value,
      partialPaidByOrder.get(orderId) ?? 0
    );
    const paidValue = isPaidOrder ? value : partialPaid;
    const current = summary.get(tableId) ?? {
      count: 0,
      total: 0,
      paidCount: 0,
      paidTotal: 0,
    };
    current.count += 1;
    current.total += value;
    current.paidTotal += paidValue;
    if (isPaidOrder || (value > 0 && paidValue >= value - 0.005)) {
      current.paidCount += 1;
    }
    summary.set(tableId, current);
  }

  return NextResponse.json(
    {
      tables: tables.map((table) => {
        const session = summary.get(table.id);
        return {
          ...table,
          open_orders: session?.count ?? 0,
          open_total: Number((session?.total ?? 0).toFixed(2)),
          paid_orders: session?.paidCount ?? 0,
          paid_total: Number((session?.paidTotal ?? 0).toFixed(2)),
        };
      }),
    },
    { status: 200 }
  );
}

/** Corpo do POST /api/tables. */
interface CreateTableBody {
  /** Estabelecimento alvo (obrigatório para `super_admin`). */
  establishment_id?: string;
  /** Nome da mesa quando cria uma só ("Mesa 01", "Varanda 3"). */
  label?: string;
  /** Geração em lote ("Mesa 01" .. "Mesa NN"). */
  generate?: {
    count?: number;
    start?: number;
    prefix?: string;
  };
}

/**
 * POST /api/tables
 *
 * Cria uma mesa (`{ label }`) ou gera várias de uma vez
 * (`{ generate: { count, start, prefix } }`, usado no botão "Gerar mesas").
 * Rótulos repetidos são ignorados na geração em lote e recusados (409) na
 * criação individual — o índice único é por estabelecimento.
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  // Cadastro de mesas é do responsável pela loja (ver `lib/waiterMode.ts`).
  if (await isWaiterSession()) return waiterCadastroResponse();

  let body: CreateTableBody;
  try {
    body = (await request.json()) as CreateTableBody;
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
      { error: "Você não tem acesso às mesas deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();

  // Mesas já cadastradas: base para a próxima ordem e para ignorar repetidos.
  const { data: existing, error: existingError } = await adminClient
    .from("restaurant_tables")
    .select("label, sort_order")
    .eq("establishment_id", establishmentId);

  if (existingError) {
    if (isMissingSchemaError(existingError.message ?? "")) {
      return missingSchemaResponse();
    }
    return NextResponse.json(
      { error: existingError.message ?? "Falha ao consultar as mesas." },
      { status: 400 }
    );
  }

  const existingRows = (existing ?? []) as Array<{
    label?: string | null;
    sort_order?: number | null;
  }>;
  const existingLabels = new Set(
    existingRows.map((row) => normalizeLabel(row.label).toLowerCase())
  );
  const nextOrder = nextSortOrder(existingRows);

  if (body.generate && typeof body.generate === "object") {
    const rawCount = Number(body.generate.count ?? 10);
    const count = Number.isFinite(rawCount)
      ? Math.min(Math.max(Math.trunc(rawCount), 1), MAX_GENERATE)
      : 10;
    const rawStart = Number(body.generate.start ?? nextOrder);
    const start = Number.isFinite(rawStart)
      ? Math.min(Math.max(Math.trunc(rawStart), 1), 999)
      : nextOrder;
    const prefix = normalizeLabel(body.generate.prefix) || "Mesa";

    const rows: Array<{ label: string; sort_order: number }> = [];
    let skipped = 0;
    for (let index = 0; index < count; index += 1) {
      const seq = start + index;
      const label = `${prefix} ${String(seq).padStart(2, "0")}`;
      if (existingLabels.has(label.toLowerCase())) {
        skipped += 1;
        continue;
      }
      existingLabels.add(label.toLowerCase());
      rows.push({ label, sort_order: seq });
    }

    if (rows.length === 0) {
      return NextResponse.json(
        {
          tables: [],
          skipped,
          error: "Todas as mesas desse intervalo já existem.",
        },
        { status: 409 }
      );
    }

    /**
     * Payload das mesas geradas. `public_code` é o código do QR Code impresso na
     * mesa (`/<slug>?mesa=CODIGO`); sem ele (base sem a migração) a mesa nasce
     * sem código e o link cai para o `id`.
     */
    const buildRows = (withPublicCode: boolean) =>
      rows.map((row) => ({
        establishment_id: establishmentId,
        label: row.label,
        sort_order: row.sort_order,
        status: "livre" as const,
        ...(withPublicCode ? { public_code: generateTablePublicCode() } : {}),
      }));

    const insertRows = (withPublicCode: boolean) =>
      adminClient
        .from("restaurant_tables")
        .insert(buildRows(withPublicCode))
        .select("*");

    let { data: created, error: insertError } = await insertRows(true);

    // Base sem a migração 20261203000001: gera as mesas sem o código do QR.
    if (insertError && isMissingPublicCodeColumn(insertError.message ?? "")) {
      ({ data: created, error: insertError } = await insertRows(false));
    } else if (isDuplicatePublicCode(insertError)) {
      // Colisão do código sorteado (improvável): uma nova tentativa com códigos
      // novos evita devolver erro para o lojista.
      ({ data: created, error: insertError } = await insertRows(true));
    }

    if (insertError) {
      if (isMissingSchemaError(insertError.message ?? "")) {
        return missingSchemaResponse();
      }
      return NextResponse.json(
        { error: insertError.message ?? "Falha ao gerar as mesas." },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { tables: created ?? [], skipped },
      { status: 201 }
    );
  }

  const label = normalizeLabel(body.label);
  if (!label) {
    return NextResponse.json(
      { error: "Informe o nome da mesa (ex.: Mesa 01)." },
      { status: 400 }
    );
  }
  if (label.length > MAX_LABEL_LENGTH) {
    return NextResponse.json(
      { error: `O nome da mesa deve ter até ${MAX_LABEL_LENGTH} caracteres.` },
      { status: 400 }
    );
  }

  /** Insere a mesa; `withPublicCode=false` cobre bases sem a migração do QR. */
  const insertTable = (withPublicCode: boolean) =>
    adminClient
      .from("restaurant_tables")
      .insert({
        establishment_id: establishmentId,
        label,
        sort_order: nextOrder,
        status: "livre",
        // Código do QR Code impresso na mesa (migração 20261203000001).
        ...(withPublicCode ? { public_code: generateTablePublicCode() } : {}),
      })
      .select("*")
      .single();

  let { data: created, error: insertError } = await insertTable(true);

  // Base sem a migração 20261203000001: cria a mesa sem o código (o QR/link cai
  // para o `id` da mesa até a migração ser executada).
  if (insertError && isMissingPublicCodeColumn(insertError.message ?? "")) {
    ({ data: created, error: insertError } = await insertTable(false));
  } else if (isDuplicatePublicCode(insertError)) {
    // Colisão do código sorteado (improvável): nova tentativa com outro código.
    ({ data: created, error: insertError } = await insertTable(true));
  }

  if (insertError) {
    if (isMissingSchemaError(insertError.message ?? "")) {
      return missingSchemaResponse();
    }
    if (isDuplicateLabel(insertError)) {
      return NextResponse.json(
        { error: `Já existe uma mesa com o nome "${label}".` },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: insertError.message ?? "Falha ao criar a mesa." },
      { status: 400 }
    );
  }

  return NextResponse.json({ table: created }, { status: 201 });
}

/** Corpo do PUT /api/tables. */
interface UpdateTableBody {
  id?: string;
  establishment_id?: string;
  /** Novo nome da mesa (edição do cadastro). */
  label?: string;
  /** Nova ordem de exibição (ordenação no painel). */
  sort_order?: number;
  /**
   * Ações de sessão:
   * - `request_bill`: marca a mesa como "fechando" (conta pedida);
   * - `close`: finaliza os pedidos abertos e libera a mesa;
   * - `reopen`: volta a mesa para "ocupada" (reabrir a conta).
   */
  action?: "request_bill" | "close" | "reopen";
  /**
   * Forma de pagamento recebida no fechamento da conta (`close`).
   *
   * Aceita os códigos de `IN_STORE_PAYMENT_OPTIONS` (`dinheiro`, `pix_salao`,
   * `cartao_salao`, `vale_salao`). Ausente = mantém a forma já gravada em cada
   * pedido (é o que acontece ao fechar a conta pelo card da mesa).
   */
  payment_method?: string;
}

/** Pedidos da comanda da mesa, separados entre já quitados e a receber. */
interface OpenOrders {
  /** Todos os pedidos da comanda (em produção + entregues nesta sessão). */
  ids: string[];
  /** Pedidos já quitados (marcados como pagos OU cobertos por pagamentos parciais). */
  paidIds: string[];
  /** Pedidos que ainda faltam receber (recebem a forma do caixa). */
  unpaidIds: string[];
  /**
   * Saldo AINDA a receber por pedido (`total - pagamentos parciais`), para o
   * fechamento não lançar na gaveta o que já entrou em `POST /api/tables/payments`.
   */
  remainingByOrder: Record<string, number>;
}

/**
 * Carrega os pedidos que compõem a comanda aberta da mesa (usado ao
 * fechar/excluir).
 *
 * Entram os pedidos em produção e os já entregues (`finalizado`) lançados nesta
 * sessão — o cliente segue na mesa e o consumo só é encerrado no "Fechar
 * conta" (`lib/tableSession.ts`). Cancelados e sessões anteriores ficam de fora.
 *
 * A separação entre pagos e pendentes é o que permite **conta dividida**: ao
 * fechar a conta só os pendentes recebem a forma de pagamento escolhida no
 * caixa, e os já quitados seguem com a sua. Quem foi pago em
 * `POST /api/tables/payments` (pagamento parcial por item/valor/cota) também
 * conta como quitado — aquele recebimento já movimentou o caixa, então o
 * fechamento só lança o saldo restante (`remainingByOrder`).
 */
async function findSessionOrders(
  table: Pick<RestaurantTable, "id" | "session_started_at">
): Promise<OpenOrders | { error: string }> {
  const adminClient = createAdminClient();

  type OrderRow = {
    id?: string;
    status?: string | null;
    created_at?: string | null;
    payment_status?: string | null;
    total?: number | string | null;
  };

  const ordersQuery = (fields: string) =>
    adminClient.from("orders").select(fields).eq("table_id", table.id);

  // `payment_status` só existe a partir da migração 20261110000028.
  const fetchRows = async (
    build: (
      fields: string
    ) => PromiseLike<{
      data: unknown;
      error: { message?: string } | null;
    }>
  ): Promise<{ rows: OrderRow[]; error: string | null }> => {
    const full = await build("id, status, created_at, payment_status, total");
    if (!full.error) {
      return { rows: (full.data ?? []) as OrderRow[], error: null };
    }
    if (!/payment_status/i.test(full.error.message ?? "")) {
      return {
        rows: [],
        error: full.error.message ?? "Falha ao consultar os pedidos da mesa.",
      };
    }

    const fallback = await build("id, status, created_at, total");
    if (fallback.error) {
      return {
        rows: [],
        error:
          fallback.error.message ?? "Falha ao consultar os pedidos da mesa.",
      };
    }
    return { rows: (fallback.data ?? []) as OrderRow[], error: null };
  };

  const inProgress = await fetchRows((fields) =>
    ordersQuery(fields).in("status", [...IN_PROGRESS_ORDER_STATUSES])
  );
  if (inProgress.error) return { error: inProgress.error };

  // Entregues na mesa: só os lançados nesta sessão (comparação no banco).
  const sessionStartedAt = table.session_started_at;
  const delivered = sessionStartedAt
    ? await fetchRows((fields) =>
        ordersQuery(fields)
          .eq("status", "finalizado")
          .gte("created_at", sessionStartedAt)
      )
    : { rows: [] as OrderRow[], error: null };
  if (delivered.error) return { error: delivered.error };

  const rows = [...inProgress.rows, ...delivered.rows];
  const ids = rows.map((row) => String(row.id));

  // Pagamentos parciais já recebidos (`table_session_payments`, migração
  // 20261207000001). Tolerante a bases sem a migração: sem ela não há parcial
  // e o fechamento recalcula tudo como antes.
  const partialByOrder = new Map<string, number>();
  if (ids.length > 0) {
    const { data: partialData, error: partialError } = await adminClient
      .from("table_session_payments")
      .select("order_id, amount")
      .in("order_id", ids);
    if (!partialError) {
      for (const row of (partialData ?? []) as Array<{
        order_id?: string | null;
        amount?: number | string | null;
      }>) {
        const orderId = typeof row.order_id === "string" ? row.order_id : "";
        if (!orderId) continue;
        partialByOrder.set(
          orderId,
          roundCurrency(
            (partialByOrder.get(orderId) ?? 0) + (Number(row.amount) || 0)
          )
        );
      }
    }
  }

  const remainingByOrder: Record<string, number> = {};
  const paidIds: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    const total = roundCurrency(Number(row.total) || 0);
    const partialPaid = Math.min(total, partialByOrder.get(id) ?? 0);
    const remaining = roundCurrency(Math.max(0, total - partialPaid));
    remainingByOrder[id] = remaining;
    // Pedido marcado como pago OU já coberto pelos pagamentos parciais: sai do
    // saldo, não recebe a forma do caixa e não entra de novo na gaveta.
    if (
      (row.payment_status ?? "").trim().toLowerCase() === "pago" ||
      remaining <= 0.005
    ) {
      paidIds.push(id);
    }
  }

  return {
    ids,
    paidIds,
    unpaidIds: ids.filter((id) => !paidIds.includes(id)),
    remainingByOrder,
  };
}

/**
 * Finaliza um conjunto de pedidos com os campos extras informados.
 *
 * `payment_status` e `payment_method` podem não existir na base (migrações
 * pendentes): a coluna que causou o erro é retirada do payload e a atualização
 * é refeita — fechar a conta nunca pode falhar por causa de schema antigo.
 */
async function finalizeOrders(
  ids: string[],
  extra: Record<string, unknown>
): Promise<{ error: string | null; count: number }> {
  const adminClient = createAdminClient();
  let payload: Record<string, unknown> = { status: "finalizado", ...extra };
  let lastMessage = "Falha ao finalizar os pedidos da mesa.";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { error, count } = await adminClient
      .from("orders")
      .update(payload, { count: "exact" })
      .in("id", ids);

    if (!error) return { error: null, count: count ?? ids.length };

    lastMessage = error.message ?? lastMessage;
    const next = { ...payload };
    let degraded = false;
    if (/payment_method/i.test(lastMessage)) {
      delete next.payment_method;
      degraded = true;
    }
    if (/payment_status/i.test(lastMessage)) {
      delete next.payment_status;
      degraded = true;
    }
    if (!degraded) return { error: lastMessage, count: 0 };
    payload = next;
  }

  return { error: lastMessage, count: 0 };
}

/**
 * Lança no caixa do PDV as vendas recebidas no fechamento de uma conta de mesa.
 *
 * O dinheiro/cartão da mesa entra na gaveta do turno aberto
 * (`cash_register_movements`), uma linha por pedido quitado neste fechamento —
 * assim o cupom do caixa continua rastreável até o pedido de origem.
 *
 * É **best-effort**: mesa fechada é a prioridade, então qualquer problema no
 * caixa (turno fechado, migração `20261205000001_create_cash_registers.sql`
 * pendente, coluna `payment_method` ausente em base antiga) apenas devolve 0 e
 * o fechamento segue normalmente.
 *
 * @param fallbackMethod Forma escolhida no caixa no fechamento; quando ausente,
 *   cada pedido mantém a forma com que foi lançado.
 * @param remainingByOrder Saldo ainda a receber por pedido (`findSessionOrders`).
 *   O que já foi recebido em `POST /api/tables/payments` (conta dividida) já
 *   movimentou o caixa naquele momento — aqui entra só o que falta, evitando
 *   lançar o mesmo consumo duas vezes na gaveta.
 * @returns Quantos pedidos foram lançados no caixa.
 */
async function recordTableSaleInCash(
  establishmentId: string,
  orderIds: string[],
  fallbackMethod: string | null,
  remainingByOrder: Record<string, number> = {}
): Promise<number> {
  if (orderIds.length === 0) return 0;

  const adminClient = createAdminClient();

  type PaidOrderRow = {
    id?: string;
    total?: number | string | null;
    payment_method?: string | null;
  };

  // `payment_method` pode não existir em bases antigas: cai para o mínimo.
  const selectOrders = (fields: string) =>
    adminClient.from("orders").select(fields).in("id", orderIds);

  let { data, error } = await selectOrders("id, total, payment_method");
  if (error && /payment_method/i.test(error.message ?? "")) {
    ({ data, error } = await selectOrders("id, total"));
  }
  if (error || !data) return 0;

  const rows = data as PaidOrderRow[];
  const sales: CashSaleEntry[] = [];

  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : "";
    const total = roundCurrency(Number(row.total) || 0);
    // Só entra na gaveta o saldo AINDA não recebido: o que já foi pago em
    // `POST /api/tables/payments` (conta dividida) movimentou o caixa naquele
    // recebimento. Sem `remainingByOrder`, vale o total do pedido (como antes).
    const remaining = remainingByOrder[id];
    const amount = roundCurrency(
      typeof remaining === "number" ? Math.min(total, Math.max(0, remaining)) : total
    );
    if (!id || amount <= 0.005) continue;
    const partiallyPaid = typeof remaining === "number" && amount < total - 0.005;
    sales.push({
      method: fallbackMethod ?? normalizeInStorePaymentMethod(row.payment_method),
      amount,
      order_id: id,
      note: partiallyPaid
        ? "Saldo restante da conta de mesa (já houve pagamento parcial)"
        : "Fechamento de conta de mesa",
    });
  }
  if (sales.length === 0) return 0;

  const open = await fetchOpenCashRegister(adminClient, establishmentId);
  if (!open.register) return 0;

  const recorded = await recordCashSaleMovements(
    adminClient,
    open.register,
    establishmentId,
    sales
  );

  return recorded.error ? 0 : sales.length;
}

/**
 * PUT /api/tables
 *
 * Edita o cadastro (nome/ordem) OU muda o estado da sessão da mesa. O "Fechar
 * conta" finaliza todos os pedidos abertos da mesa e volta o status para
 * `livre` — o `table_label` gravado em cada pedido continua intacto, então o
 * histórico segue identificável mesmo se a mesa for excluída depois.
 *
 * No fechamento, pedidos já recebidos em `POST /api/tables/payments` (conta
 * dividida, inclusive com a taxa de garçom) são apenas finalizados: o caixa
 * recebe só o saldo restante de cada pedido (`recordTableSaleInCash`).
 */
export async function PUT(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: UpdateTableBody;
  try {
    body = (await request.json()) as UpdateTableBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) {
    return NextResponse.json(
      { error: "Informe o id da mesa." },
      { status: 400 }
    );
  }

  const loaded = await loadTable(id, guard.user.id, guard.isSuperAdmin);
  if ("response" in loaded) return loaded.response;
  const table = loaded.table;

  const adminClient = createAdminClient();
  const action = typeof body.action === "string" ? body.action.trim() : "";

  // ---- Ações de sessão -----------------------------------------------------
  if (action === "request_bill" || action === "reopen") {
    const startedAt = table.session_started_at ?? new Date().toISOString();
    const { data: updated, error } = await adminClient
      .from("restaurant_tables")
      .update({
        status: action === "request_bill" ? "fechando" : "ocupada",
        session_started_at: startedAt,
      })
      .eq("id", table.id)
      .select("*")
      .single();

    if (error) {
      return NextResponse.json(
        { error: error.message ?? "Falha ao atualizar a mesa." },
        { status: 400 }
      );
    }
    return NextResponse.json({ table: updated, closed_orders: 0 });
  }

  // ---- "Fechar conta / Liberar mesa" ---------------------------------------
  if (action === "close") {
    const current = await findSessionOrders(table);
    if ("error" in current) {
      return NextResponse.json({ error: current.error }, { status: 400 });
    }

    // Forma de pagamento escolhida no caixa ao fechar a conta. Sem ela
    // (fechamento pelo card da mesa, sem seleção), os pedidos mantêm a forma
    // que já tinham.
    const paymentMethod =
      typeof body.payment_method === "string" && body.payment_method.trim()
        ? normalizeInStorePaymentMethod(body.payment_method)
        : null;

    let closedOrders = 0;

    // Pedidos ainda a receber (inclui os já entregues na mesa que não foram
    // quitados): finaliza, marca como pagos e grava a forma recebida no caixa.
    // Pedidos cobertos por pagamentos parciais (`POST /api/tables/payments`)
    // entram em `paidIds` e só são finalizados, sem nova movimentação de caixa.
    if (current.unpaidIds.length > 0) {
      const result = await finalizeOrders(current.unpaidIds, {
        payment_status: "pago",
        ...(paymentMethod ? { payment_method: paymentMethod } : {}),
      });
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      closedOrders += result.count;
    }

    // Pedidos já quitados na comanda (conta dividida): só saem do salão,
    // preservando a forma com que foram recebidos.
    if (current.paidIds.length > 0) {
      const result = await finalizeOrders(current.paidIds, {});
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      closedOrders += result.count;
    }

    // Vendas recebidas neste fechamento entram na gaveta do caixa do PDV
    // (best-effort: sem caixa aberto/migração pendente a mesa fecha igual).
    // Só o saldo de cada pedido: a parte já recebida em
    // `POST /api/tables/payments` já movimentou o caixa.
    const cashMovements = await recordTableSaleInCash(
      table.establishment_id,
      current.unpaidIds,
      paymentMethod,
      current.remainingByOrder
    );

    // Encerra a sessão: `session_started_at` volta para null, então o próximo
    // cliente que sentar na mesa começa uma comanda zerada (os pedidos desta
    // sessão, agora todos `finalizado`, deixam de pertencer à nova sessão).
    const { data: updated, error } = await adminClient
      .from("restaurant_tables")
      .update({ status: "livre", session_started_at: null })
      .eq("id", table.id)
      .select("*")
      .single();

    if (error) {
      return NextResponse.json(
        { error: error.message ?? "Falha ao liberar a mesa." },
        { status: 400 }
      );
    }

    return NextResponse.json({
      table: updated,
      closed_orders: closedOrders,
      /** Pedidos que estavam pendentes e foram recebidos neste fechamento. */
      paid_orders: current.unpaidIds.length,
      /** Forma de pagamento gravada (null = mantida a de cada pedido). */
      payment_method: paymentMethod,
      /** Pedidos lançados na gaveta do caixa do PDV (0 = caixa fechado). */
      cash_movements: cashMovements,
    });
  }

  // ---- Edição do cadastro --------------------------------------------------
  // Modo garçom: o salão fecha conta e lança pedido, mas o cadastro de mesas
  // (nome/ordem) continua sendo tarefa do responsável pela loja.
  if (await isWaiterSession()) return waiterCadastroResponse();

  const updates: Record<string, unknown> = {};

  if (body.label !== undefined) {
    const label = normalizeLabel(body.label);
    if (!label) {
      return NextResponse.json(
        { error: "O nome da mesa não pode ficar vazio." },
        { status: 400 }
      );
    }
    if (label.length > MAX_LABEL_LENGTH) {
      return NextResponse.json(
        {
          error: `O nome da mesa deve ter até ${MAX_LABEL_LENGTH} caracteres.`,
        },
        { status: 400 }
      );
    }
    updates.label = label;
  }

  if (body.sort_order !== undefined) {
    const sortOrder = Number(body.sort_order);
    if (!Number.isFinite(sortOrder)) {
      return NextResponse.json(
        { error: "Ordem de exibição inválida." },
        { status: 400 }
      );
    }
    updates.sort_order = Math.trunc(sortOrder);
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json(
      { error: "Informe o novo nome, a ordem ou uma ação de sessão." },
      { status: 400 }
    );
  }

  const { data: updated, error } = await adminClient
    .from("restaurant_tables")
    .update(updates)
    .eq("id", table.id)
    .select("*")
    .single();

  if (error) {
    if (isDuplicateLabel(error)) {
      return NextResponse.json(
        { error: "Já existe uma mesa com esse nome." },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: error.message ?? "Falha ao atualizar a mesa." },
      { status: 400 }
    );
  }

  return NextResponse.json({ table: updated, closed_orders: 0 });
}

/**
 * DELETE /api/tables?id=…
 *
 * Exclui uma mesa **livre**. Mesa com comanda aberta (pedidos em produção ou já
 * entregues ainda não recebidos) responde 409 — nesse caso o caminho é "Fechar
 * conta" (finaliza os pedidos) e só depois excluir.
 * A FK de `orders.table_id` é `ON DELETE SET NULL`, então o histórico continua
 * intacto e identificável pelo `table_label` copiado no pedido.
 */
export async function DELETE(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  // Excluir mesa é cadastro: bloqueado no modo garçom.
  if (await isWaiterSession()) return waiterCadastroResponse();

  const id = (new URL(request.url).searchParams.get("id") ?? "").trim();
  if (!id) {
    return NextResponse.json(
      { error: "Informe o id da mesa." },
      { status: 400 }
    );
  }

  const loaded = await loadTable(id, guard.user.id, guard.isSuperAdmin);
  if ("response" in loaded) return loaded.response;
  const table = loaded.table;

  const current = await findSessionOrders(table);
  if ("error" in current) {
    return NextResponse.json({ error: current.error }, { status: 400 });
  }
  if (current.ids.length > 0) {
    return NextResponse.json(
      {
        error: `A ${table.label} ainda tem ${current.ids.length} pedido(s) em aberto. Feche a conta antes de excluir.`,
      },
      { status: 409 }
    );
  }

  const adminClient = createAdminClient();
  const { error } = await adminClient
    .from("restaurant_tables")
    .delete()
    .eq("id", table.id);

  if (error) {
    return NextResponse.json(
      { error: error.message ?? "Falha ao excluir a mesa." },
      { status: 400 }
    );
  }

  return NextResponse.json({ deleted: true, id: table.id }, { status: 200 });
}

