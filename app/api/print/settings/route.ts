import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import {
  normalizePrintSettings,
  validatePrintSettings,
} from "@/lib/printSettings";
import {
  isMissingPrintSchemaError,
  loadPrintSettings,
  PRINT_SETTINGS_MIGRATION_MESSAGE,
} from "@/lib/printQueue";
import { loadPrintAgentToken } from "@/lib/printAgent";

/**
 * Configuração de impressão térmica/agente local (`establishments.print_settings`).
 *
 * GET /api/print/settings?establishment_id=…
 *   → `{ settings, migration_pending, warning, agent_token }`
 *   onde `agent_token` traz `{ token, created_at, updated_at, migration_pending,
 *   warning }` da tabela `print_agent_tokens` (usado pelo card para
 *   copiar/gerar/revogar o token do agente Windows).
 *
 * PUT /api/print/settings
 *   Body: `{ establishment_id?, settings }`
 *   → `{ settings }` normalizado e validado no servidor.
 *
 * Em base sem a migração `20261214000001_create_print_jobs.sql` o GET devolve a
 * configuração padrão com `migration_pending: true` (o card mostra o aviso) e o
 * PUT responde 400 com o SQL/migração pendente. Nada quebra a loja.
 */

interface PrintSettingsBody {
  establishment_id?: string;
  settings?: unknown;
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

  const adminClient = createAdminClient();
  const loaded = await loadPrintSettings(
    adminClient,
    target.establishmentId
  );
  if (loaded.warning && !loaded.migrationPending) {
    return NextResponse.json({ error: loaded.warning }, { status: 400 });
  }

  const agentToken = await loadPrintAgentToken(
    adminClient,
    target.establishmentId
  );

  return NextResponse.json(
    {
      settings: loaded.settings,
      migration_pending: loaded.migrationPending,
      warning: loaded.warning,
      agent_token: {
        token: agentToken.token,
        created_at: agentToken.createdAt,
        updated_at: agentToken.updatedAt,
        migration_pending: agentToken.migrationPending,
        warning: agentToken.warning,
      },
    },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}

export async function PUT(request: Request) {
  let body: PrintSettingsBody;
  try {
    body = (await request.json()) as PrintSettingsBody;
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

  const settings = normalizePrintSettings(body.settings);
  const validationError = validatePrintSettings(settings);
  if (validationError) {
    return NextResponse.json({ error: validationError }, { status: 400 });
  }

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from("establishments")
    .update({ print_settings: settings })
    .eq("id", target.establishmentId)
    .select("print_settings")
    .single();

  if (error) {
    const missing = isMissingPrintSchemaError(error);
    return NextResponse.json(
      {
        error: missing
          ? PRINT_SETTINGS_MIGRATION_MESSAGE
          : (error.message ?? "Falha ao salvar a configuração de impressão."),
      },
      { status: 400 }
    );
  }

  const saved = data as unknown as { print_settings?: unknown } | null;
  return NextResponse.json(
    { settings: normalizePrintSettings(saved?.print_settings ?? settings) },
    { status: 200 }
  );
}
