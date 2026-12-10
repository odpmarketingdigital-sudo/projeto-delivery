import { NextResponse } from "next/server";
import {
  CASH_HISTORY_MAX_DAYS,
  CASH_HISTORY_MAX_SHIFTS,
  loadCashRegisterHistory,
} from "@/lib/cashRegister";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import type { CashRegisterHistory } from "@/lib/types";

/**
 * Histórico do caixa do PDV (`/painel/pdv` → "Histórico de caixa").
 *
 * `GET /api/cash-register/history?establishment_id=…&start_date=…&end_date=…`
 *
 * Devolve os turnos de caixa cujo **`opened_at`** cai na janela informada, cada
 * um com o resumo recalculado a partir dos movimentos (`lib/cashRegister`):
 * fundo de troco, vendas por forma de pagamento (incluindo a bandeira do
 * cartão), sangrias/suprimentos, dinheiro esperado x contado e a diferença da
 * conferência. Também devolve os totais somados do período.
 *
 * Parâmetros:
 *  - `start_date` / `end_date`: ISO completo (o painel manda o início e o fim do
 *    dia LOCAL do operador convertidos para UTC) ou `YYYY-MM-DD`. Ausentes: os
 *    últimos 30 dias. A janela é limitada a `CASH_HISTORY_MAX_DAYS` dias.
 *  - `limit`: máximo de turnos (teto `CASH_HISTORY_MAX_SHIFTS`).
 *
 * A leitura usa o client **service role** porque a RLS do caixa é somente de
 * leitura e o painel precisa do histórico de turnos já fechados.
 */

/** Milissegundos de um dia (usado nas janelas padrão). */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Janela padrão do histórico: últimos 30 dias. */
const DEFAULT_RANGE_DAYS = 30;

/** Lê uma data da query string (`YYYY-MM-DD` ou ISO). */
function readDateParam(value: string | null): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * GET /api/cash-register/history?establishment_id=…&start_date=…&end_date=…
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
      { error: "Você não tem acesso ao caixa deste estabelecimento." },
      { status: 403 }
    );
  }

  const rawStart = params.get("start_date");
  const rawEnd = params.get("end_date");
  const end = readDateParam(rawEnd) ?? new Date();
  const start =
    readDateParam(rawStart) ?? new Date(end.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);

  if (rawStart && !readDateParam(rawStart)) {
    return NextResponse.json(
      { error: "Data inicial inválida: use uma data no formato AAAA-MM-DD." },
      { status: 400 }
    );
  }
  if (rawEnd && !readDateParam(rawEnd)) {
    return NextResponse.json(
      { error: "Data final inválida: use uma data no formato AAAA-MM-DD." },
      { status: 400 }
    );
  }
  if (start.getTime() > end.getTime()) {
    return NextResponse.json(
      { error: "A data inicial não pode ser maior que a data final." },
      { status: 400 }
    );
  }

  const rangeDays = (end.getTime() - start.getTime()) / DAY_MS;
  if (rangeDays > CASH_HISTORY_MAX_DAYS) {
    return NextResponse.json(
      {
        error: `O período do histórico não pode passar de ${CASH_HISTORY_MAX_DAYS} dias.`,
      },
      { status: 400 }
    );
  }

  const rawLimit = Number(params.get("limit"));
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(CASH_HISTORY_MAX_SHIFTS, Math.trunc(rawLimit))
      : CASH_HISTORY_MAX_SHIFTS;

  const adminClient = createAdminClient();
  const loaded = await loadCashRegisterHistory(adminClient, establishmentId, {
    start: start.toISOString(),
    end: end.toISOString(),
    limit,
  });
  if ("error" in loaded) {
    return NextResponse.json({ error: loaded.error }, { status: 400 });
  }

  const history: CashRegisterHistory = loaded.history;
  return NextResponse.json(history, { status: 200 });
}
