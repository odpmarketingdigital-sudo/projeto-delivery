import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  createWebhookSecret,
  disconnectWebhookConfig,
  isMissingWebhookColumnError,
  loadWebhookConfig,
  WEBHOOK_COLUMNS_SQL,
  WEBHOOK_MIGRATION_FILE,
} from "@/lib/integrations/webhookDispatcher";
import {
  DEFAULT_WEBHOOK_EVENTS,
  normalizeWebhookEvents,
  normalizeWebhookUrl,
} from "@/lib/integrations/webhookEvents";

/** Colunas de `establishments` usadas na leitura da configuração. */
const CONFIG_COLUMNS =
  "id, webhook_enabled, webhook_url, webhook_secret, webhook_events, webhook_updated_at";

/** Corpo aceito no PUT. */
export interface WebhookConfigPayload {
  establishment_id?: string;
  /** Liga/desliga o envio automático. */
  enabled?: unknown;
  /** URL HTTPS do parceiro. `null`/string vazia limpa o campo. */
  url?: unknown;
  /** Lista de eventos assinados (`order.created` etc.). */
  events?: unknown;
}

/** Resposta padrão quando o banco ainda não recebeu a migração. */
function migrationResponse() {
  return NextResponse.json({
    config: {
      enabled: false,
      url: null,
      secret: null,
      events: DEFAULT_WEBHOOK_EVENTS,
      updated_at: null,
      ready: false,
    },
    migration_required: true,
    warning:
      `A configuração de webhook ainda não existe no banco. Execute a migração ` +
      `${WEBHOOK_MIGRATION_FILE} no SQL Editor do Supabase. SQL: ${WEBHOOK_COLUMNS_SQL}`,
    sql: WEBHOOK_COLUMNS_SQL,
  });
}

/**
 * GET /api/integrations/webhooks?establishment_id=...
 * Devolve a configuração da loja (URL, eventos e segredo de assinatura).
 * O segredo só é exposto ao dono/super admin autenticado — ele precisa ser
 * copiado para o parceiro validar a assinatura.
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    new URL(request.url).searchParams.get("establishment_id")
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

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishments")
    .select(CONFIG_COLUMNS)
    .eq("id", resolved.id)
    .maybeSingle();

  if (error && isMissingWebhookColumnError(error)) return migrationResponse();
  if (error) {
    console.error("[webhooks] falha ao ler configuração", error.message);
    return NextResponse.json(
      { error: "Não foi possível carregar a configuração do webhook." },
      { status: 500 }
    );
  }
  if (!data) {
    return NextResponse.json(
      { error: "Estabelecimento não encontrado." },
      { status: 404 }
    );
  }

  const row = data as Record<string, unknown>;
  const urlValidation = normalizeWebhookUrl(row.webhook_url);
  const secret =
    typeof row.webhook_secret === "string" && row.webhook_secret.trim()
      ? row.webhook_secret.trim()
      : null;
  const updatedAt =
    typeof row.webhook_updated_at === "string" ? row.webhook_updated_at : null;

  return NextResponse.json({
    config: {
      enabled: row.webhook_enabled === true,
      url: urlValidation.ok ? urlValidation.url : null,
      secret,
      events: normalizeWebhookEvents(row.webhook_events),
      updated_at: updatedAt,
      ready: urlValidation.ok && Boolean(secret),
    },
    migration_required: false,
  });
}

/**
 * PUT /api/integrations/webhooks
 * Salva a URL, os eventos e o estado (ligado/desligado). Se a loja ainda não
 * tiver segredo, um novo é gerado na primeira gravação.
 */
export async function PUT(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: WebhookConfigPayload;
  try {
    body = (await request.json()) as WebhookConfigPayload;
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

  const adminClient = createAdminClient();
  const current = await loadWebhookConfig(adminClient, resolved.id);
  if (!current) {
    return NextResponse.json(
      { error: "Estabelecimento não encontrado." },
      { status: 404 }
    );
  }

  const enabled =
    typeof body.enabled === "boolean" ? body.enabled : current.enabled;

  let url = current.url;
  if ("url" in body) {
    const raw = body.url;
    if (raw === null || (typeof raw === "string" && !raw.trim())) {
      url = null;
    } else {
      const validation = normalizeWebhookUrl(raw);
      if (!validation.ok) {
        return NextResponse.json({ error: validation.error }, { status: 400 });
      }
      url = validation.url;
    }
  }

  const events =
    "events" in body
      ? normalizeWebhookEvents(body.events)
      : current.events.length > 0
        ? current.events
        : DEFAULT_WEBHOOK_EVENTS;

  if (events.length === 0) {
    return NextResponse.json(
      { error: "Selecione ao menos um evento para enviar ao parceiro." },
      { status: 400 }
    );
  }

  if (enabled && !url) {
    return NextResponse.json(
      { error: "Informe a URL HTTPS do parceiro antes de ativar o webhook." },
      { status: 400 }
    );
  }

  const secret = current.secret ?? createWebhookSecret();
  const updatedAt = new Date().toISOString();

  const { error } = await adminClient
    .from("establishments")
    .update({
      webhook_enabled: enabled,
      webhook_url: url,
      webhook_secret: secret,
      webhook_events: events,
      webhook_updated_at: updatedAt,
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
    console.error("[webhooks] falha ao salvar configuração", error.message);
    return NextResponse.json(
      { error: "Não foi possível salvar a configuração do webhook." },
      { status: 500 }
    );
  }

  return NextResponse.json({
    config: {
      enabled,
      url,
      secret,
      events,
      updated_at: updatedAt,
      ready: Boolean(url) && Boolean(secret),
    },
    migration_required: false,
  });
}

/**
 * DELETE /api/integrations/webhooks?establishment_id=...
 * Desconecta o sistema de entregas: desliga o envio automático, apaga a URL e
 * invalida o segredo de assinatura. A preferência de eventos, o histórico de
 * entregas e os pedidos da loja continuam intactos.
 */
export async function DELETE(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    new URL(request.url).searchParams.get("establishment_id")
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

  const result = await disconnectWebhookConfig({ establishmentId: resolved.id });

  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.error,
        migration_required: result.migrationRequired === true,
        ...(result.migrationRequired ? { sql: WEBHOOK_COLUMNS_SQL } : {}),
      },
      { status: result.status }
    );
  }

  const config = result.config;

  return NextResponse.json({
    config: {
      enabled: config.enabled,
      url: config.url,
      secret: config.secret,
      events: config.events,
      updated_at: config.updatedAt,
      ready: config.ready,
    },
    disconnected: true,
    migration_required: false,
  });
}



