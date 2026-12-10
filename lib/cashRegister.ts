/**
 * Caixa do PDV de balcão — leitura e lançamentos no banco.
 *
 * Módulo de SERVIDOR (usa `createAdminClient`): é importado pelas rotas
 * `/api/cash-register*` e por `/api/pdv/checkout`.
 *
 * Modelo (migração `20261205000001_create_cash_registers.sql`):
 *  - `cash_registers` = um TURNO (abertura com fundo de troco → fechamento com
 *    conferência de dinheiro);
 *  - `cash_register_movements` = cada entrada/saída da gaveta (`sale`, `sangria`,
 *    `suprimento`).
 *
 * O resumo do turno é calculado em memória a partir dos movimentos — a
 * quantidade por turno é pequena e isso evita views/RPCs no banco. As páginas
 * são lidas em blocos de 1000 (limite padrão do PostgREST) para que o total não
 * seja truncado em turnos longos.
 */

import { normalizeCardBrandName } from "@/lib/cardBrands";
import { normalizeInStorePaymentMethod } from "@/lib/paymentLabels";
import { roundCurrency } from "@/lib/pdv";
import { createAdminClient } from "@/lib/supabase/server";
import type {
  CashRegister,
  CashRegisterHistory,
  CashRegisterMovement,
  CashRegisterState,
  CashRegisterSummary,
  CashSaleEntry,
} from "@/lib/types";

/** Migração que cria as tabelas do caixa. */
export const CASH_REGISTER_MIGRATION_FILE =
  "20261205000001_create_cash_registers.sql";

/** Mensagem padrão quando a migração do caixa ainda não foi aplicada. */
export const CASH_REGISTER_MIGRATION_MESSAGE = `Caixa indisponível: execute a migração ${CASH_REGISTER_MIGRATION_FILE} no Supabase.`;

/** Cliente Supabase com service role (mesmo tipo usado nas rotas). */
export type CashAdminClient = ReturnType<typeof createAdminClient>;

/** `true` quando o erro do PostgREST é "tabela/coluna não existe". */
export function isCashRegisterSchemaMissing(message: string): boolean {
  return /does not exist|could not find|schema cache/i.test(message);
}

/** Resumo zerado (caixa fechado ou turno recém-aberto). */
export function emptyCashRegisterSummary(
  openingAmount = 0
): CashRegisterSummary {
  const opening = roundCurrency(Math.max(0, Number(openingAmount) || 0));
  return {
    opening_amount: opening,
    sales_total: 0,
    sales_count: 0,
    discount_total: 0,
    cash_sales_total: 0,
    supplies_total: 0,
    withdrawals_total: 0,
    by_method: {},
    by_card_brand: {},
    expected_cash: opening,
    received_total: 0,
  };
}

/**
 * Resumo do turno a partir dos movimentos.
 *
 * `expected_cash` é o dinheiro que deve estar na gaveta:
 * fundo de troco + vendas em dinheiro + suprimentos - sangrias.
 */
export function summarizeCashMovements(
  register: CashRegister | null,
  movements: CashRegisterMovement[]
): CashRegisterSummary {
  const summary = emptyCashRegisterSummary(register?.opening_amount ?? 0);
  if (!register) return summary;

  let cashIn = summary.opening_amount;
  let cashOut = 0;

  for (const movement of movements) {
    const amount = roundCurrency(Math.abs(Number(movement.amount) || 0));

    if (movement.type === "sale") {
      const method = normalizeInStorePaymentMethod(movement.payment_method);
      summary.sales_total = roundCurrency(summary.sales_total + amount);
      summary.sales_count += 1;
      summary.discount_total = roundCurrency(
        summary.discount_total + (Number(movement.discount) || 0)
      );
      summary.received_total = roundCurrency(summary.received_total + amount);
      summary.by_method[method] = roundCurrency(
        (summary.by_method[method] ?? 0) + amount
      );
      // Cartão por bandeira (informação da maquininha). Movimentos antigos não
      // têm a coluna — e vendas sem bandeira continuam apenas em `by_method`.
      const brand = normalizeCardBrandName(movement.card_brand);
      if (brand) {
        summary.by_card_brand[brand] = roundCurrency(
          (summary.by_card_brand[brand] ?? 0) + amount
        );
      }
      if (method === "dinheiro") {
        summary.cash_sales_total = roundCurrency(
          summary.cash_sales_total + amount
        );
        cashIn = roundCurrency(cashIn + amount);
      }
      continue;
    }

    if (movement.type === "suprimento") {
      summary.supplies_total = roundCurrency(summary.supplies_total + amount);
      cashIn = roundCurrency(cashIn + amount);
      continue;
    }

    if (movement.type === "sangria") {
      summary.withdrawals_total = roundCurrency(
        summary.withdrawals_total + amount
      );
      cashOut = roundCurrency(cashOut + amount);
    }
  }

  summary.expected_cash = roundCurrency(cashIn - cashOut);
  return summary;
}

/** Tamanho de página ao varrer movimentos (limite padrão do PostgREST). */
const MOVEMENT_PAGE_SIZE = 1000;

/** Quantas páginas de movimentos o turno pode ter (proteção contra loop). */
const MOVEMENT_MAX_PAGES = 20;

/** Turno aberto do estabelecimento (o banco garante no máximo um). */
export async function fetchOpenCashRegister(
  client: CashAdminClient,
  establishmentId: string
): Promise<{
  register: CashRegister | null;
  error: string | null;
  missingSchema: boolean;
}> {
  const { data, error } = await client
    .from("cash_registers")
    .select("*")
    .eq("establishment_id", establishmentId)
    .eq("status", "open")
    .maybeSingle();

  if (error) {
    const message = error.message ?? "Falha ao carregar o caixa.";
    return {
      register: null,
      error: message,
      missingSchema: isCashRegisterSchemaMissing(message),
    };
  }

  return {
    register: data ? (data as CashRegister) : null,
    error: null,
    missingSchema: false,
  };
}

/** Movimentos do turno, em ordem cronológica, paginados. */
async function fetchTurnMovements(
  client: CashAdminClient,
  registerId: string
): Promise<{ movements: CashRegisterMovement[]; error: string | null }> {
  const all: CashRegisterMovement[] = [];

  for (let page = 0; page < MOVEMENT_MAX_PAGES; page += 1) {
    const from = page * MOVEMENT_PAGE_SIZE;
    const to = from + MOVEMENT_PAGE_SIZE - 1;
    const { data, error } = await client
      .from("cash_register_movements")
      .select("*")
      .eq("cash_register_id", registerId)
      .order("created_at", { ascending: true })
      .range(from, to);

    if (error) {
      return {
        movements: all,
        error: error.message ?? "Falha ao carregar os movimentos do caixa.",
      };
    }

    const rows = (data ?? []) as CashRegisterMovement[];
    all.push(...rows);
    if (rows.length < MOVEMENT_PAGE_SIZE) break;
  }

  return { movements: all, error: null };
}

/**
 * Estado completo do caixa: turno aberto, movimentos, resumo e a última
 * conferência fechada.
 */
export async function loadCashRegisterState(
  client: CashAdminClient,
  establishmentId: string
): Promise<{ state: CashRegisterState } | { error: string }> {
  const open = await fetchOpenCashRegister(client, establishmentId);

  if (open.missingSchema) {
    return {
      state: {
        register: null,
        movements: [],
        summary: emptyCashRegisterSummary(),
        last_closed: null,
        migration_required: true,
      },
    };
  }
  if (open.error) return { error: open.error };

  const { data: lastClosedData } = await client
    .from("cash_registers")
    .select("*")
    .eq("establishment_id", establishmentId)
    .eq("status", "closed")
    .order("closed_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const lastClosed = lastClosedData ? (lastClosedData as CashRegister) : null;

  if (!open.register) {
    return {
      state: {
        register: null,
        movements: [],
        summary: emptyCashRegisterSummary(),
        last_closed: lastClosed,
      },
    };
  }

  const movementsResult = await fetchTurnMovements(client, open.register.id);
  if (movementsResult.error) {
    return { error: movementsResult.error };
  }

  return {
    state: {
      register: open.register,
      movements: movementsResult.movements,
      summary: summarizeCashMovements(open.register, movementsResult.movements),
      last_closed: lastClosed,
    },
  };
}

/**
 * Lança as vendas de um pedido na gaveta do turno aberto.
 *
 * Uma linha por forma de pagamento (`sale`); o desconto do pedido é gravado no
 * primeiro movimento para não repetir no resumo.
 */
export async function recordCashSaleMovements(
  client: CashAdminClient,
  register: CashRegister,
  establishmentId: string,
  sales: CashSaleEntry[]
): Promise<{ error: string | null }> {
  const rows = sales
    .map((sale) => ({
      amount: roundCurrency(Number(sale.amount) || 0),
      sale,
    }))
    .filter((entry) => entry.amount > 0)
    .map(({ amount, sale }, index) => ({
      cash_register_id: register.id,
      establishment_id: establishmentId,
      order_id: sale.order_id ?? null,
      type: "sale" as const,
      payment_method: normalizeInStorePaymentMethod(sale.method),
      // Cartão: tipo (crédito/débito) + bandeira da maquininha. Opcionais —
      // a bandeira só existe quando o operador escolheu no PDV.
      card_type: sale.card_type ?? null,
      card_brand: normalizeCardBrandName(sale.card_brand),
      amount,
      discount: index === 0 ? roundCurrency(Number(sale.discount) || 0) : 0,
      note: sale.note?.trim().slice(0, 200) || null,
    }));

  if (rows.length === 0) return { error: null };

  const { error } = await client
    .from("cash_register_movements")
    .insert(rows);

  if (!error) return { error: null };

  const message = error.message ?? "";
  // Base sem a migração `20261206000001_add_card_brand_to_cash_movements.sql`:
  // o movimento é gravado sem tipo/bandeira (perder a venda no caixa seria
  // pior do que perder a bandeira).
  if (/card_type|card_brand/i.test(message)) {
    const legacyRows = rows.map((row) => ({
      cash_register_id: row.cash_register_id,
      establishment_id: row.establishment_id,
      order_id: row.order_id,
      type: row.type,
      payment_method: row.payment_method,
      amount: row.amount,
      discount: row.discount,
      note: row.note,
    }));
    const retry = await client
      .from("cash_register_movements")
      .insert(legacyRows);
    return { error: retry.error?.message ?? null };
  }

  return { error: message || null };
}

/** Máximo de turnos devolvidos pelo histórico (proteção de payload). */
export const CASH_HISTORY_MAX_SHIFTS = 90;

/** Período máximo aceito pelo histórico (evita varredura de anos). */
export const CASH_HISTORY_MAX_DAYS = 366;

/** Consulta do histórico: janela fechada em ISO/UTC. */
export interface CashHistoryQuery {
  /** Início do período (inclusive), em ISO/UTC. */
  start: string;
  /** Fim do período (inclusive), em ISO/UTC. */
  end: string;
  /** Máximo de turnos (padrão e teto: `CASH_HISTORY_MAX_SHIFTS`). */
  limit?: number;
}

/** Histórico vazio (base sem a migração do caixa ou período sem turnos). */
function emptyCashHistory(
  start: string,
  end: string,
  migrationRequired = false
): CashRegisterHistory {
  return {
    entries: [],
    start_date: start,
    end_date: end,
    totals: {
      shifts: 0,
      sales_total: 0,
      sales_count: 0,
      discount_total: 0,
      cash_sales_total: 0,
      supplies_total: 0,
      withdrawals_total: 0,
      received_total: 0,
      difference_total: 0,
      by_method: {},
      by_card_brand: {},
    },
    ...(migrationRequired ? { migration_required: true } : {}),
  };
}

/** Soma `source` em `target` (mantendo o arredondamento em centavos). */
function accumulateCashTotals(
  target: Record<string, number>,
  source: Record<string, number>
): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = roundCurrency((target[key] ?? 0) + value);
  }
}

/**
 * Histórico de caixa por período: turnos abertos/fechados cujo `opened_at` cai
 * na janela, cada um com o resumo recalculado a partir dos movimentos.
 *
 * É a mesma conta do fechamento (`summarizeCashMovements`), então a tela mostra
 * para cada turno: fundo de troco, vendas por forma de pagamento (com a
 * bandeira do cartão), sangrias/suprimentos, dinheiro esperado x contado e a
 * diferença — além dos totais somados do período.
 */
export async function loadCashRegisterHistory(
  client: CashAdminClient,
  establishmentId: string,
  query: CashHistoryQuery
): Promise<{ history: CashRegisterHistory } | { error: string }> {
  const limit = Math.min(
    CASH_HISTORY_MAX_SHIFTS,
    Math.max(1, Math.trunc(Number(query.limit) || CASH_HISTORY_MAX_SHIFTS))
  );

  const { data, error } = await client
    .from("cash_registers")
    .select("*")
    .eq("establishment_id", establishmentId)
    .gte("opened_at", query.start)
    .lte("opened_at", query.end)
    .order("opened_at", { ascending: false })
    .limit(limit);

  if (error) {
    const message = error.message ?? "";
    if (isCashRegisterSchemaMissing(message)) {
      return { history: emptyCashHistory(query.start, query.end, true) };
    }
    return { error: message || "Falha ao carregar o histórico do caixa." };
  }

  const registers = (data ?? []) as CashRegister[];
  if (registers.length === 0) {
    return { history: emptyCashHistory(query.start, query.end) };
  }

  // Movimentos de TODOS os turnos em uma única varredura paginada.
  const registerIds = registers.map((register) => register.id);
  const movementsByRegister = new Map<string, CashRegisterMovement[]>();

  for (let page = 0; page < MOVEMENT_MAX_PAGES; page += 1) {
    const from = page * MOVEMENT_PAGE_SIZE;
    const to = from + MOVEMENT_PAGE_SIZE - 1;
    const movementsQuery = await client
      .from("cash_register_movements")
      .select("*")
      .in("cash_register_id", registerIds)
      .order("created_at", { ascending: true })
      .range(from, to);

    if (movementsQuery.error) {
      return {
        error:
          movementsQuery.error.message ??
          "Falha ao carregar os movimentos do caixa.",
      };
    }

    const rows = (movementsQuery.data ?? []) as CashRegisterMovement[];
    for (const row of rows) {
      const list = movementsByRegister.get(row.cash_register_id) ?? [];
      list.push(row);
      movementsByRegister.set(row.cash_register_id, list);
    }
    if (rows.length < MOVEMENT_PAGE_SIZE) break;
  }

  const history = emptyCashHistory(query.start, query.end);
  history.entries = registers.map((register) => {
    const movements = movementsByRegister.get(register.id) ?? [];
    return {
      register,
      summary: summarizeCashMovements(register, movements),
      // Do mais recente para o mais antigo (o resumo já foi calculado antes).
      movements: [...movements].reverse(),
    };
  });

  for (const entry of history.entries) {
    const summary = entry.summary;
    history.totals.shifts += 1;
    history.totals.sales_total = roundCurrency(
      history.totals.sales_total + summary.sales_total
    );
    history.totals.sales_count += summary.sales_count;
    history.totals.discount_total = roundCurrency(
      history.totals.discount_total + summary.discount_total
    );
    history.totals.cash_sales_total = roundCurrency(
      history.totals.cash_sales_total + summary.cash_sales_total
    );
    history.totals.supplies_total = roundCurrency(
      history.totals.supplies_total + summary.supplies_total
    );
    history.totals.withdrawals_total = roundCurrency(
      history.totals.withdrawals_total + summary.withdrawals_total
    );
    history.totals.received_total = roundCurrency(
      history.totals.received_total + summary.received_total
    );
    history.totals.difference_total = roundCurrency(
      history.totals.difference_total +
        (Number(entry.register.difference_amount) || 0)
    );
    accumulateCashTotals(history.totals.by_method, summary.by_method);
    accumulateCashTotals(history.totals.by_card_brand, summary.by_card_brand);
  }

  return { history };
}
