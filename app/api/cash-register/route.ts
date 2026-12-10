import { NextResponse } from "next/server";
import {
  CASH_REGISTER_MIGRATION_MESSAGE,
  fetchOpenCashRegister,
  isCashRegisterSchemaMissing,
  loadCashRegisterState,
  type CashAdminClient,
} from "@/lib/cashRegister";
import { formatPdvCurrency, roundCurrency } from "@/lib/pdv";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import type { CashRegisterState } from "@/lib/types";

/**
 * Caixa do PDV de balcão (`/painel/pdv`).
 *
 * `GET /api/cash-register?establishment_id=…`
 *   Devolve o `CashRegisterState` (turno aberto, movimentos, resumo do turno e a
 *   última conferência fechada). Quando a migração
 *   `20261205000001_create_cash_registers.sql` ainda não foi aplicada, a resposta
 *   vem com `migration_required: true` e o PDV continua vendendo sem caixa.
 *
 * `POST /api/cash-register` — uma rota, três ações (`action`):
 *   - `open`     → `{ opening_amount?, notes? }` abre o turno com o fundo de
 *                  troco. Responde **409** se já existe um turno aberto (o banco
 *                  também garante um único `status = 'open'` por loja);
 *   - `movement` → `{ type: "sangria" | "suprimento", amount, notes? }` lança uma
 *                  retirada/reforço na gaveta do turno aberto;
 *   - `close`    → `{ closing_amount, notes? }` faz a conferência: grava o dinheiro
 *                  contado, o esperado (calculado dos movimentos) e a sobra/falta.
 *
 * Todas as escritas passam pelo client **service role** (`createAdminClient`): a
 * RLS de `cash_registers`/`cash_register_movements` é somente de leitura, então o
 * navegador nunca abre/fecha o caixa direto no Supabase.
 *
 * O `POST` responde `{ state, message }`: o estado já recalculado (a tela não
 * precisa de um segundo GET) e a mensagem pronta para o operador.
 */

/** Teto de sanidade para valores digitados no caixa (R$ 1 milhão). */
const MAX_AMOUNT = 1_000_000;

/** Corpo aceito pelo POST. */
interface CashRegisterBody {
  /** Estabelecimento alvo (obrigatório para o `super_admin`). */
  establishment_id?: string;
  /** `open` | `movement` | `close`. */
  action?: string;
  /** Fundo de troco da abertura (R$, aceita "50,00"). */
  opening_amount?: unknown;
  /** Valor da sangria/suprimento (R$). */
  amount?: unknown;
  /** Tipo do movimento: `sangria` (retirada) ou `suprimento` (reforço). */
  type?: string;
  /** Dinheiro contado no fechamento (R$). */
  closing_amount?: unknown;
  /** Observação livre (abertura/movimento/fechamento). */
  notes?: unknown;
}

/**
 * Lê um valor monetário do corpo da requisição.
 *
 * Aceita número ou texto em pt-BR ("50,00"). Devolve `null` para valores
 * inválidos, negativos ou acima do teto — a rota responde 400 nesses casos.
 */
function readAmount(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const raw =
    typeof value === "string"
      ? Number(value.trim().replace(/\./g, "").replace(",", "."))
      : value;
  if (!Number.isFinite(raw) || raw < 0) return null;
  const amount = roundCurrency(raw);
  return amount > MAX_AMOUNT ? null : amount;
}

/** Observação curta (`cash_register_movements.note` = 200 caracteres). */
function readNote(value: unknown, maxLength = 200): string | null {
  if (typeof value !== "string") return null;
  const note = value.trim().slice(0, maxLength);
  return note || null;
}

/** Erro de migração do caixa (a tela mostra "migração pendente"). */
function migrationResponse() {
  return NextResponse.json(
    { error: CASH_REGISTER_MIGRATION_MESSAGE, migration_required: true },
    { status: 400 }
  );
}

/**
 * Devolve o estado do caixa já atualizado + a mensagem da ação executada.
 * Usado por todas as ações do POST para não repetir a serialização.
 */
async function respondWithState(
  client: CashAdminClient,
  establishmentId: string,
  message: string,
  status = 200
) {
  const loaded = await loadCashRegisterState(client, establishmentId);
  if ("error" in loaded) {
    return NextResponse.json({ error: loaded.error }, { status: 400 });
  }
  return NextResponse.json({ state: loaded.state, message }, { status });
}


/**
 * GET /api/cash-register?establishment_id=xxx
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const requestedId = new URL(request.url).searchParams.get("establishment_id");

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
      { error: "Você não tem acesso ao caixa deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();
  const loaded = await loadCashRegisterState(adminClient, establishmentId);
  if ("error" in loaded) {
    return NextResponse.json({ error: loaded.error }, { status: 400 });
  }

  const state: CashRegisterState = loaded.state;
  return NextResponse.json(state, { status: 200 });
}

/**
 * POST /api/cash-register
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: CashRegisterBody;
  try {
    body = (await request.json()) as CashRegisterBody;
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
      { error: "Você não tem acesso ao caixa deste estabelecimento." },
      { status: 403 }
    );
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "open" && action !== "movement" && action !== "close") {
    return NextResponse.json(
      { error: 'Ação inválida: use "open", "movement" ou "close".' },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  // ---- Abrir o caixa --------------------------------------------------------
  if (action === "open") {
    // Fundo de troco é opcional: ausente/vazio = R$ 0,00 (gaveta sem troco).
    const openingAmount =
      body.opening_amount === undefined ||
      body.opening_amount === null ||
      body.opening_amount === ""
        ? 0
        : readAmount(body.opening_amount);

    if (openingAmount === null) {
      return NextResponse.json(
        { error: "Informe um fundo de troco válido (R$ 0,00 ou mais)." },
        { status: 400 }
      );
    }

    const open = await fetchOpenCashRegister(adminClient, establishmentId);
    if (open.missingSchema) return migrationResponse();
    if (open.error) {
      return NextResponse.json({ error: open.error }, { status: 400 });
    }
    if (open.register) {
      return NextResponse.json(
        {
          error:
            "O caixa já está aberto. Feche o turno atual antes de abrir outro.",
        },
        { status: 409 }
      );
    }

    const { error } = await adminClient.from("cash_registers").insert({
      establishment_id: establishmentId,
      status: "open",
      opened_at: new Date().toISOString(),
      opened_by: guard.user.id,
      opening_amount: openingAmount,
      notes: readNote(body.notes),
    });

    if (error) {
      const message = error.message ?? "Falha ao abrir o caixa.";
      if (isCashRegisterSchemaMissing(message)) return migrationResponse();
      // Índice único parcial `cash_registers_one_open_per_establishment`.
      if (/duplicate|unique/i.test(message)) {
        return NextResponse.json(
          {
            error:
              "O caixa já está aberto. Feche o turno atual antes de abrir outro.",
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ error: message }, { status: 400 });
    }

    return respondWithState(
      adminClient,
      establishmentId,
      `Caixa aberto com fundo de troco de ${formatPdvCurrency(openingAmount)}.`,
      201
    );
  }

  // ---- Sangria / suprimento -------------------------------------------------
  if (action === "movement") {
    const type =
      body.type === "sangria"
        ? "sangria"
        : body.type === "suprimento"
          ? "suprimento"
          : null;
    if (!type) {
      return NextResponse.json(
        { error: 'Tipo de movimento inválido: use "sangria" ou "suprimento".' },
        { status: 400 }
      );
    }

    const amount = readAmount(body.amount);
    if (amount === null || amount <= 0) {
      return NextResponse.json(
        { error: "Informe um valor maior que zero para o movimento." },
        { status: 400 }
      );
    }

    const loaded = await loadCashRegisterState(adminClient, establishmentId);
    if ("error" in loaded) {
      return NextResponse.json({ error: loaded.error }, { status: 400 });
    }
    const { state } = loaded;
    if (!state.register) {
      // Migração ausente = caixa indisponível; banco sem turno = caixa fechado.
      if (state.migration_required) return migrationResponse();
      return NextResponse.json(
        { error: "Abra o caixa antes de lançar sangrias ou suprimentos." },
        { status: 409 }
      );
    }

    // A sangria não pode retirar mais dinheiro do que a gaveta tem (fundo +
    // vendas em dinheiro + suprimentos - sangrias anteriores).
    if (type === "sangria" && amount > state.summary.expected_cash + 0.005) {
      return NextResponse.json(
        {
          error: `A sangria (${formatPdvCurrency(
            amount
          )}) é maior que o dinheiro esperado na gaveta (${formatPdvCurrency(
            state.summary.expected_cash
          )}).`,
        },
        { status: 400 }
      );
    }

    const { error } = await adminClient
      .from("cash_register_movements")
      .insert({
        cash_register_id: state.register.id,
        establishment_id: establishmentId,
        order_id: null,
        type,
        // Sangria/suprimento não têm forma de pagamento (só dinheiro na gaveta).
        payment_method: null,
        amount,
        discount: 0,
        note: readNote(body.notes),
      });

    if (error) {
      const message = error.message ?? "Falha ao lançar o movimento.";
      if (isCashRegisterSchemaMissing(message)) return migrationResponse();
      return NextResponse.json({ error: message }, { status: 400 });
    }

    return respondWithState(
      adminClient,
      establishmentId,
      type === "sangria"
        ? `Sangria de ${formatPdvCurrency(amount)} lançada no caixa.`
        : `Suprimento de ${formatPdvCurrency(amount)} lançado no caixa.`
    );
  }

  // ---- Fechar o caixa (conferência) ----------------------------------------
  const closingAmount = readAmount(body.closing_amount);
  if (closingAmount === null) {
    return NextResponse.json(
      { error: "Informe o dinheiro contado na gaveta (R$ 0,00 ou mais)." },
      { status: 400 }
    );
  }

  const loaded = await loadCashRegisterState(adminClient, establishmentId);
  if ("error" in loaded) {
    return NextResponse.json({ error: loaded.error }, { status: 400 });
  }
  const { state } = loaded;
  if (!state.register) {
    if (state.migration_required) return migrationResponse();
    return NextResponse.json(
      { error: "Nenhum caixa aberto para fechar." },
      { status: 409 }
    );
  }

  const expected = state.summary.expected_cash;
  const difference = roundCurrency(closingAmount - expected);

  const { error } = await adminClient
    .from("cash_registers")
    .update({
      status: "closed",
      closed_at: new Date().toISOString(),
      closed_by: guard.user.id,
      closing_amount: closingAmount,
      expected_amount: expected,
      difference_amount: difference,
      closing_notes: readNote(body.notes, 500),
    })
    .eq("id", state.register.id)
    .eq("status", "open");

  if (error) {
    const message = error.message ?? "Falha ao fechar o caixa.";
    if (isCashRegisterSchemaMissing(message)) return migrationResponse();
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const balanceLabel =
    difference === 0
      ? "sem sobra nem falta"
      : difference > 0
        ? `sobra de ${formatPdvCurrency(difference)}`
        : `falta de ${formatPdvCurrency(Math.abs(difference))}`;

  return respondWithState(
    adminClient,
    establishmentId,
    `Caixa fechado: esperado ${formatPdvCurrency(
      expected
    )}, contado ${formatPdvCurrency(closingAmount)} (${balanceLabel}). ` +
      `Vendas do turno: ${formatPdvCurrency(
        state.summary.sales_total
      )} em ${state.summary.sales_count} venda(s).`
  );
}

