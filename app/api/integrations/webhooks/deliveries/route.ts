import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  resendWebhookDelivery,
  WEBHOOK_DELIVERIES_TABLE,
  WEBHOOK_MIGRATION_FILE,
} from "@/lib/integrations/webhookDispatcher";

/** Campos devolvidos no histórico (sem o payload completo). */
const DELIVERY_COLUMNS =
  "id, order_id, event, status, http_status, duration_ms, attempt, is_test, error_message, created_at";

const MAX_LIMIT = 50;

function isMissingTableError(error: { message?: string | null }): boolean {
  const message = error.message ?? "";
  return /does not exist|could not find|schema cache/i.test(message);
}

/**
 * GET /api/integrations/webhooks/deliveries?establishment_id=...&limit=10
 * Histórico das últimas tentativas de entrega (sucesso/falha) da loja.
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

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao histórico de webhook desta loja." },
      { status: 403 }
    );
  }

  const requested = Number(params.get("limit") ?? 10);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(requested)))
    : 10;

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from(WEBHOOK_DELIVERIES_TABLE)
    .select(DELIVERY_COLUMNS)
    .eq("establishment_id", resolved.id)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json({
        deliveries: [],
        migration_required: true,
        warning:
          `O histórico de entregas ainda não existe no banco. Execute a migração ` +
          `${WEBHOOK_MIGRATION_FILE} no SQL Editor do Supabase.`,
      });
    }
    console.error("[webhooks] falha ao listar entregas", error.message);
    return NextResponse.json(
      { error: "Não foi possível carregar o histórico de entregas." },
      { status: 500 }
    );
  }

  return NextResponse.json({
    deliveries: data ?? [],
    migration_required: false,
  });
}

/**
 * POST /api/integrations/webhooks/deliveries
 * Reenvia uma entrega registrada (mesmo payload, nova assinatura).
 * Corpo: `{ establishment_id?, delivery_id }`.
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: { establishment_id?: string; delivery_id?: string };
  try {
    body = (await request.json()) as {
      establishment_id?: string;
      delivery_id?: string;
    };
  } catch {
    return NextResponse.json({ error: "JSON inválido." }, { status: 400 });
  }

  const deliveryId = body.delivery_id?.trim();
  if (!deliveryId) {
    return NextResponse.json(
      { error: "Informe o id da entrega que deve ser reenviada." },
      { status: 400 }
    );
  }

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    body.establishment_id
  );
  if ("response" in resolved) return resolved.response;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao histórico de webhook desta loja." },
      { status: 403 }
    );
  }

  const result = await resendWebhookDelivery({
    establishmentId: resolved.id,
    deliveryId,
  });

  return NextResponse.json(
    {
      ok: result.ok,
      http_status: result.httpStatus,
      error: result.error,
      duration_ms: result.durationMs,
      delivery_id: result.deliveryId,
    },
    { status: result.deliveryId ? 200 : 400 }
  );
}
