import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  revokePrintAgentToken,
  savePrintAgentToken,
  type PrintAgentTokenState,
} from "@/lib/printAgent";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * Gerenciamento do token do agente de impressão (somente dono/super admin).
 *
 * POST /api/print/settings/agent-token
 *   Body: `{ establishment_id? }` → gera/rotaciona o token e devolve
 *   `{ agent_token: { token, created_at, updated_at, migration_pending, warning } }`.
 *
 * DELETE /api/print/settings/agent-token?establishment_id=…
 *   (ou body `{ establishment_id? }`) → revoga o token; o agente passa a
 *   receber 401 nas rotas `/api/print/agent/*`.
 *
 * O GET do token é feito por `GET /api/print/settings`, que devolve o estado
 * atual em `agent_token` junto com a configuração de impressão.
 */

interface AgentTokenBody {
  establishment_id?: unknown;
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

async function readOptionalBody(
  request: Request
): Promise<AgentTokenBody> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AgentTokenBody;
    }
  } catch {
    // Corpo vazio/inválido em DELETE é aceito; o establishment_id vem da query.
  }
  return {};
}

interface AgentTokenResponse {
  token: string | null;
  created_at: string | null;
  updated_at: string | null;
  migration_pending: boolean;
  warning: string | null;
}

function tokenResponse(state: PrintAgentTokenState): AgentTokenResponse {
  return {
    token: state.token,
    created_at: state.createdAt,
    updated_at: state.updatedAt,
    migration_pending: false,
    warning: null,
  };
}

export async function POST(request: Request) {
  const body = await readOptionalBody(request);
  const target = await resolveTarget(
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if ("response" in target) return target.response;

  const admin = createAdminClient();
  const saved = await savePrintAgentToken(admin, target.establishmentId);
  if (!saved.ok) {
    return NextResponse.json(
      {
        error: saved.error,
        ...(saved.migrationPending ? { migration_required: true } : {}),
      },
      {
        status: saved.migrationPending ? 400 : 500,
        headers: { "Cache-Control": "no-store" },
      }
    );
  }

  return NextResponse.json(
    { agent_token: tokenResponse(saved.state) },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(request: Request) {
  const queryId = new URL(request.url).searchParams.get("establishment_id");
  const body = await readOptionalBody(request);
  const requestedId =
    typeof body.establishment_id === "string"
      ? body.establishment_id
      : queryId;

  const target = await resolveTarget(requestedId);
  if ("response" in target) return target.response;

  const admin = createAdminClient();
  const revoked = await revokePrintAgentToken(admin, target.establishmentId);
  if (!revoked.ok) {
    return NextResponse.json(
      {
        error: revoked.error,
        ...(revoked.migrationPending ? { migration_required: true } : {}),
      },
      {
        status: revoked.migrationPending ? 400 : 500,
        headers: { "Cache-Control": "no-store" },
      }
    );
  }

  return NextResponse.json(
    {
      agent_token: tokenResponse(revoked.state),
    },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}
