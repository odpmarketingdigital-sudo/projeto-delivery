import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  DEFAULT_SERVICE_FEE_PERCENT,
  MAX_SERVICE_FEE_PERCENT,
} from "@/lib/tableBillSplit";
import {
  readEstablishmentServiceFee,
  saveEstablishmentServiceFeePercent,
} from "@/lib/tableServiceFee";

/**
 * TAXA DE GARÇOM do estabelecimento (`establishments.service_fee_percent`,
 * migração 20261219000001).
 *
 * GET /api/establishment/service-fee?establishment_id=…
 *   → `{ service_fee_percent, default_service_fee_percent, migration_required }`
 * PUT /api/establishment/service-fee
 *   → `{ establishment_id?, service_fee_percent }` grava o percentual (0–100;
 *     `0` desativa a sugestão de taxa).
 *
 * O percentual é só o valor SUGERIDO no modal de recebimento de mesa
 * ("Cobrar taxa de garçom"): quem decide cobrar em cada pagamento é o operador
 * — `POST /api/tables/payments` recebe `service_fee_applied` e revalida a taxa
 * contra este percentual.
 *
 * Autorização: sessão válida + dono da loja (ou `super_admin`), igual ao PIN do
 * modo garçom (`/api/establishment/waiter-pin`). O card que consome esta rota é
 * `app/painel/configuracoes/ServiceFeeCard.tsx`, renderizado em
 * `/painel/configuracoes/pagamentos` (desde a remoção da tela Salão).
 */

/** Corpo aceito no PUT. */
interface ServiceFeeBody {
  /** Loja alvo (obrigatório apenas para `super_admin`). */
  establishment_id?: unknown;
  /** Percentual da taxa de garçom (0–100). */
  service_fee_percent?: unknown;
}

/**
 * Resolve a loja alvo da requisição e confirma que o usuário pode gerenciá-la.
 * Devolve `{ establishmentId }` ou `{ response }` com o erro HTTP pronto.
 */
async function resolveTarget(
  requestedId: string | null
): Promise<{ establishmentId: string } | { response: NextResponse }> {
  const guard = await requireMenuAccess();
  if (!guard.ok) return { response: guard.response };

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId
  );
  if ("response" in resolved) return { response: resolved.response };

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return {
      response: NextResponse.json(
        { error: "Você não tem acesso a este estabelecimento." },
        { status: 403 }
      ),
    };
  }

  return { establishmentId: resolved.id };
}

/** GET — percentual configurado na loja (padrão do sistema quando ausente). */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const target = await resolveTarget(params.get("establishment_id"));
  if ("response" in target) return target.response;

  const result = await readEstablishmentServiceFee(target.establishmentId);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json(
    {
      service_fee_percent: result.state.percent,
      default_service_fee_percent: DEFAULT_SERVICE_FEE_PERCENT,
      migration_required: result.state.migrationRequired,
    },
    { status: 200 }
  );
}

/** PUT — grava o percentual sugerido de taxa de garçom (0 desativa). */
export async function PUT(request: Request) {
  let body: ServiceFeeBody;
  try {
    body = (await request.json()) as ServiceFeeBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const target = await resolveTarget(
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if ("response" in target) return target.response;

  // Aceita número ou texto ("12,5" / "12.5") digitado no card.
  const raw = body.service_fee_percent;
  const numeric =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw.replace(",", "."))
        : Number.NaN;
  if (
    !Number.isFinite(numeric) ||
    numeric < 0 ||
    numeric > MAX_SERVICE_FEE_PERCENT
  ) {
    return NextResponse.json(
      {
        error: `Informe um percentual entre 0 e ${MAX_SERVICE_FEE_PERCENT} (0 desativa a taxa de garçom).`,
      },
      { status: 400 }
    );
  }

  const saved = await saveEstablishmentServiceFeePercent(
    target.establishmentId,
    numeric
  );
  if (!saved.ok) {
    return NextResponse.json({ error: saved.error }, { status: 400 });
  }

  return NextResponse.json(
    { service_fee_percent: saved.state.percent },
    { status: 200 }
  );
}
