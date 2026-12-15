import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  enqueueOrderPrintJobs,
  enqueueTestPrintJob,
  listPrintJobs,
} from "@/lib/printQueue";

/**
 * Fila de impressão ESC/POS (`public.print_jobs`).
 *
 * GET /api/print/jobs?establishment_id=…&limit=25
 *   → `{ jobs, migration_pending, warning }` (últimos jobs, sem o base64)
 *
 * POST /api/print/jobs
 *   - `{ establishment_id?, order_id, station_key?, job_type?, context? }`
 *     enfileira o cupom/ficha do pedido para a estação informada. Se a estação
 *     estiver desativada/no modo navegador, responde `queued: 0` +
 *     `fallback: true` para a tela chamar `window.print()`.
 *   - `{ establishment_id?, action: "test", station_key? }`
 *     enfileira um cupom de teste ESC/POS.
 *
 * A impressão é best-effort: migração pendente devolve `queued: 0` + aviso em
 * vez de erro 500, mantendo o fallback do navegador intacto.
 */

interface PrintJobBody {
  establishment_id?: string;
  action?: string;
  order_id?: string;
  station_key?: string;
  job_type?: string;
  context?: unknown;
}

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

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const target = await resolveTarget(params.get("establishment_id"));
  if ("response" in target) return target.response;

  const rawLimit = Number(params.get("limit") ?? "25");
  const limit = Number.isFinite(rawLimit) ? rawLimit : 25;
  const result = await listPrintJobs(target.establishmentId, limit);
  if (result.warning && !result.migrationPending) {
    return NextResponse.json({ error: result.warning }, { status: 400 });
  }

  return NextResponse.json(
    {
      jobs: result.jobs,
      migration_pending: result.migrationPending,
      warning: result.warning,
    },
    { status: 200 }
  );
}

export async function POST(request: Request) {
  let body: PrintJobBody;
  try {
    body = (await request.json()) as PrintJobBody;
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

  const action = typeof body.action === "string" ? body.action.trim() : "";
  const jobTypeInput =
    typeof body.job_type === "string" ? body.job_type.trim().toLowerCase() : "";
  const stationKey =
    typeof body.station_key === "string" && body.station_key.trim()
      ? body.station_key.trim()
      : "counter";

  if (action === "test" || jobTypeInput === "test") {
    const outcome = await enqueueTestPrintJob({
      establishmentId: target.establishmentId,
      stationKey,
    });
    return NextResponse.json(
      {
        queued: outcome.queued,
        jobs: outcome.jobs,
        fallback: outcome.fallback,
        warning: outcome.warning,
      },
      { status: outcome.queued > 0 ? 201 : 200 }
    );
  }

  const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
  if (!orderId) {
    return NextResponse.json(
      { error: "Informe o pedido (order_id) ou action=\"test\"." },
      { status: 400 }
    );
  }

  const outcome = await enqueueOrderPrintJobs({
    establishmentId: target.establishmentId,
    orderId,
    stationKeys: [stationKey],
    jobType: jobTypeInput === "kitchen" ? "kitchen" : "order",
    context: body.context,
  });

  if (outcome.notFound) {
    return NextResponse.json(
      { error: outcome.warning ?? "Pedido não encontrado." },
      { status: 404 }
    );
  }

  return NextResponse.json(
    {
      queued: outcome.queued,
      jobs: outcome.jobs,
      fallback: outcome.fallback,
      warning: outcome.warning,
    },
    { status: 200 }
  );
}
