import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  createWebhookSecret,
  isMissingWebhookColumnError,
  WEBHOOK_COLUMNS_SQL,
  WEBHOOK_MIGRATION_FILE,
} from "@/lib/integrations/webhookDispatcher";

/**
 * POST /api/integrations/webhooks/secret
 * Gera um novo segredo de assinatura (HMAC-SHA256) para a loja.
 *
 * Atenção: o segredo antigo deixa de valer imediatamente — o parceiro precisa
 * ser atualizado com o novo valor antes de voltar a validar as requisições.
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

  const secret = createWebhookSecret();
  const adminClient = createAdminClient();
  const { error } = await adminClient
    .from("establishments")
    .update({
      webhook_secret: secret,
      webhook_updated_at: new Date().toISOString(),
    })
    .eq("id", resolved.id);

  if (error && isMissingWebhookColumnError(error)) {
    return NextResponse.json(
      {
        error:
          `As colunas de webhook ainda não existem no banco. Execute a migração ` +
          `${WEBHOOK_MIGRATION_FILE} no SQL Editor do Supabase. SQL: ${WEBHOOK_COLUMNS_SQL}`,
        migration_required: true,
        sql: WEBHOOK_COLUMNS_SQL,
      },
      { status: 400 }
    );
  }
  if (error) {
    console.error("[webhooks] falha ao gerar segredo", error.message);
    return NextResponse.json(
      { error: "Não foi possível gerar um novo segredo agora." },
      { status: 500 }
    );
  }

  return NextResponse.json({ secret });
}
