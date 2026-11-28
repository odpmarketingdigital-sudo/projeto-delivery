import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { sendWebhookTest } from "@/lib/integrations/webhookDispatcher";

/**
 * POST /api/integrations/webhooks/test
 * Envia o evento `order.test` com dados fictícios para a URL cadastrada.
 *
 * Responde 400 quando a loja ainda não tem URL/segredo configurados (nada foi
 * enviado) e 200 com `ok: false` quando o parceiro respondeu erro/timeout —
 * nesse caso a tentativa fica registrada em `webhook_deliveries`.
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: { establishment_id?: string };
  try {
    body = (await request.json()) as { establishment_id?: string };
  } catch {
    return NextResponse.json({ error: "JSON inválido." }, { status: 400 });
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
      { error: "Você não tem acesso à configuração de webhook desta loja." },
      { status: 403 }
    );
  }

  const result = await sendWebhookTest({ establishmentId: resolved.id });

  return NextResponse.json(
    {
      ok: result.ok,
      http_status: result.httpStatus,
      error: result.error,
      duration_ms: result.durationMs,
      delivery_id: result.deliveryId,
    },
    // Sem `delivery_id` o envio nem começou (configuração incompleta).
    { status: result.deliveryId ? 200 : 400 }
  );
}
