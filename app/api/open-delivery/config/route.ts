import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  OPEN_DELIVERY_MIGRATION_HINT,
  disconnectOpenDeliveryConfig,
  emptyOpenDeliveryConfig,
  loadOpenDeliveryConfig,
  saveOpenDeliveryConfig,
  type OpenDeliveryConfigSaveInput,
} from "@/lib/openDelivery/config";
import { testOpenDeliveryConnection } from "@/lib/openDelivery/dispatcher";
import type { OpenDeliveryConfig } from "@/lib/openDelivery/types";

/**
 * /api/open-delivery/config — configuração do PDV da loja.
 *
 *  - `GET`  → configuração atual (credenciais, versão, ambiente, segredo);
 *  - `PUT`  → valida e salva (o `2.0` é recusado enquanto não envia pedidos);
 *  - `POST` → **Testar conexão** (força um novo `access_token` no PDV);
 *  - `DELETE` → **Desconectar integração** (limpa URL, credenciais e segredo).
 *
 * Todas as operações exigem sessão + permissão sobre o estabelecimento; o
 * `client_secret` só aparece para o dono/super admin que abriu a tela.
 */

/** Formato devolvido ao painel (snake_case, como as demais rotas da API). */
function serializeConfig(config: OpenDeliveryConfig) {
  return {
    establishment_id: config.establishmentId,
    enabled: config.enabled,
    protocol_version: config.protocolVersion,
    environment: config.environment,
    base_url: config.baseUrl,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    merchant_id: config.merchantId,
    webhook_secret: config.webhookSecret,
    last_sync_at: config.lastSyncAt,
    updated_at: config.updatedAt,
    ready: config.ready,
  };
}

/** Resposta padrão quando a migration ainda não rodou. */
function migrationResponse(establishmentId: string) {
  return NextResponse.json({
    config: serializeConfig(emptyOpenDeliveryConfig(establishmentId)),
    migration_required: true,
    warning: OPEN_DELIVERY_MIGRATION_HINT,
  });
}

/** Guarda comum: sessão + loja resolvida + permissão. */
async function authorize(requestedId: string | null) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return { ok: false as const, response: guard.response };

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId
  );
  if ("response" in resolved) {
    return { ok: false as const, response: resolved.response };
  }

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Você não tem acesso à integração Open Delivery desta loja." },
        { status: 403 }
      ),
    };
  }

  return { ok: true as const, establishmentId: resolved.id };
}

/**
 * GET /api/open-delivery/config?establishment_id=...
 * Loja sem registro devolve a configuração em branco (`configured: false`).
 */
export async function GET(request: Request) {
  const auth = await authorize(
    new URL(request.url).searchParams.get("establishment_id")
  );
  if (!auth.ok) return auth.response;

  const adminClient = createAdminClient();
  const loaded = await loadOpenDeliveryConfig(adminClient, auth.establishmentId);

  if (loaded.status === "migration_required") {
    return migrationResponse(auth.establishmentId);
  }
  if (loaded.status === "error") {
    return NextResponse.json({ error: loaded.error }, { status: 500 });
  }
  if (loaded.status === "missing") {
    return NextResponse.json({
      config: serializeConfig(emptyOpenDeliveryConfig(auth.establishmentId)),
      configured: false,
      migration_required: false,
    });
  }

  return NextResponse.json({
    config: serializeConfig(loaded.config),
    configured: true,
    migration_required: false,
  });
}

/**
 * PUT /api/open-delivery/config
 * Corpo: { establishment_id?, enabled?, protocol_version?, environment?,
 *          base_url?, client_id?, client_secret?, merchant_id?,
 *          regenerate_secret? }
 */
export async function PUT(request: Request) {
  let body: OpenDeliveryConfigSaveInput & { establishment_id?: string };
  try {
    body = (await request.json()) as OpenDeliveryConfigSaveInput & {
      establishment_id?: string;
    };
  } catch {
    return NextResponse.json({ error: "JSON inválido." }, { status: 400 });
  }

  const auth = await authorize(body.establishment_id ?? null);
  if (!auth.ok) return auth.response;

  const adminClient = createAdminClient();
  const loaded = await loadOpenDeliveryConfig(adminClient, auth.establishmentId);

  if (loaded.status === "migration_required") {
    return NextResponse.json(
      {
        error: `As tabelas da integração ainda não existem no banco. ${OPEN_DELIVERY_MIGRATION_HINT}`,
        migration_required: true,
      },
      { status: 400 }
    );
  }
  if (loaded.status === "error") {
    return NextResponse.json({ error: loaded.error }, { status: 500 });
  }

  const current =
    loaded.status === "ok"
      ? loaded.config
      : emptyOpenDeliveryConfig(auth.establishmentId);

  const saved = await saveOpenDeliveryConfig(
    adminClient,
    auth.establishmentId,
    body,
    current
  );

  if (!saved.ok) {
    return NextResponse.json(
      {
        error: saved.error,
        ...(saved.migrationRequired ? { migration_required: true } : {}),
      },
      { status: saved.status }
    );
  }

  return NextResponse.json({
    config: serializeConfig(saved.config),
    configured: true,
    migration_required: false,
  });
}

/**
 * POST /api/open-delivery/config — “Testar conexão”.
 * Corpo: { establishment_id? }
 */
export async function POST(request: Request) {
  let body: { establishment_id?: string };
  try {
    body = (await request.json()) as { establishment_id?: string };
  } catch {
    return NextResponse.json({ error: "JSON inválido." }, { status: 400 });
  }

  const auth = await authorize(body.establishment_id ?? null);
  if (!auth.ok) return auth.response;

  const result = await testOpenDeliveryConnection({
    establishmentId: auth.establishmentId,
  });

  return NextResponse.json(
    {
      ok: result.ok,
      message: result.message,
      http_status: result.httpStatus,
      duration_ms: result.durationMs,
      event_id: result.eventId,
    },
    // Sem `event_id` o teste nem chegou a autenticar (configuração incompleta).
    { status: result.ok ? 200 : result.eventId ? 200 : 400 }
  );
}

/**
 * DELETE /api/open-delivery/config?establishment_id=...
 * Desconecta a integração Open Delivery: desliga o envio automático, apaga a
 * URL do PDV, as credenciais OAuth2 e o segredo de retorno. O histórico de
 * eventos e os pedidos da loja continuam intactos.
 */
export async function DELETE(request: Request) {
  const auth = await authorize(
    new URL(request.url).searchParams.get("establishment_id")
  );
  if (!auth.ok) return auth.response;

  const adminClient = createAdminClient();
  const result = await disconnectOpenDeliveryConfig(
    adminClient,
    auth.establishmentId
  );

  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.error,
        ...(result.migrationRequired ? { migration_required: true } : {}),
      },
      { status: result.status }
    );
  }

  return NextResponse.json({
    config: serializeConfig(result.config),
    configured: false,
    disconnected: true,
    migration_required: false,
  });
}
