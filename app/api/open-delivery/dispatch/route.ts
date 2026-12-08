import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { dispatchOrderToOpenDelivery } from "@/lib/openDelivery/dispatcher";

/**
 * POST /api/open-delivery/dispatch — envio manual (reenvio) do pedido ao PDV.
 *
 * O envio automático acontece em `POST /api/orders` (via `after()`), sem
 * bloquear o checkout. Esta rota serve para o lojista reenviar um pedido quando
 * o PDV estava fora do ar ou a integração foi ativada depois da criação.
 *
 * Corpo: `{ establishment_id?, order_id }`
 * Respostas: 200 (com `ok: true/false` do PDV), 400, 403, 404.
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: { establishment_id?: string; order_id?: string };
  try {
    body = (await request.json()) as {
      establishment_id?: string;
      order_id?: string;
    };
  } catch {
    return NextResponse.json({ error: "JSON inválido." }, { status: 400 });
  }

  const orderId = body.order_id?.trim();
  if (!orderId) {
    return NextResponse.json(
      { error: "Informe o pedido que deve ser enviado ao PDV." },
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
      { error: "Você não tem acesso aos pedidos desta loja." },
      { status: 403 }
    );
  }

  // Confere que o pedido é da loja antes de qualquer chamada externa.
  const adminClient = createAdminClient();
  const { data: orderRow, error: orderError } = await adminClient
    .from("orders")
    .select("id, establishment_id")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) {
    return NextResponse.json(
      { error: orderError.message ?? "Falha ao localizar o pedido." },
      { status: 400 }
    );
  }
  if (!orderRow) {
    return NextResponse.json({ error: "Pedido não encontrado." }, { status: 404 });
  }
  if ((orderRow as { establishment_id?: string }).establishment_id !== resolved.id) {
    return NextResponse.json(
      { error: "O pedido não pertence a este estabelecimento." },
      { status: 403 }
    );
  }

  const result = await dispatchOrderToOpenDelivery({
    establishmentId: resolved.id,
    orderId,
  });

  // `skipped` = integração desligada/incompleta: nada foi enviado.
  const status = result.skipped ? 400 : 200;

  return NextResponse.json(
    {
      ok: result.ok,
      skipped: result.skipped,
      reason: result.reason,
      http_status: result.httpStatus,
      error: result.error,
      duration_ms: result.durationMs,
      event_id: result.eventId,
      external_order_id: result.externalOrderId,
    },
    { status }
  );
}
