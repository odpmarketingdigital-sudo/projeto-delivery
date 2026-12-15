import { NextResponse } from "next/server";
import { authenticatePrintAgent } from "@/lib/printAgent";
import {
  isMissingPrintSchemaError,
  PRINT_JOBS_MIGRATION_MESSAGE,
} from "@/lib/printQueue";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * Confirmação de um job pelo agente de impressão local.
 *
 * POST /api/print/agent/ack
 *   Headers: `Authorization: Bearer <token do agente>` (ou `x-print-agent-token`)
 *   Body: `{ id, status: "printed" | "error", error_message?: string }`
 *   → `{ ok: true, job: { id, status, error_message, printed_at } }`
 *
 * Só atualiza jobs da loja autenticada. `printed_at` é sempre definido pelo
 * servidor (nunca confia no relógio da estação).
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ERROR_MESSAGE_LENGTH = 500;

async function readJsonObject(
  request: Request
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const auth = await authenticatePrintAgent(request);
  if (!auth.ok) return auth.response;

  const body = await readJsonObject(request);
  if (!body) {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!UUID_PATTERN.test(id)) {
    return NextResponse.json(
      { error: "Informe o id (UUID) do job de impressão." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const status =
    body.status === "printed" || body.status === "error" ? body.status : null;
  if (!status) {
    return NextResponse.json(
      { error: 'status deve ser "printed" ou "error".' },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  let errorMessage: string | null = null;
  if (status === "error") {
    const raw =
      typeof body.error_message === "string" ? body.error_message.trim() : "";
    errorMessage =
      (raw || "Falha na impressão informada pelo agente.").slice(
        0,
        MAX_ERROR_MESSAGE_LENGTH
      );
  }

  const admin = createAdminClient();
  const { data: existing, error: findError } = await admin
    .from("print_jobs")
    .select("id")
    .eq("id", id)
    .eq("establishment_id", auth.establishmentId)
    .maybeSingle();

  if (findError) {
    if (isMissingPrintSchemaError(findError)) {
      return NextResponse.json(
        {
          error: PRINT_JOBS_MIGRATION_MESSAGE,
          migration_required: true,
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    console.error("[print-agent] Falha ao localizar job:", findError.message);
    return NextResponse.json(
      { error: "Falha ao localizar o job de impressão." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (!existing) {
    return NextResponse.json(
      { error: "Job de impressão não encontrado para este agente." },
      { status: 404, headers: { "Cache-Control": "no-store" } }
    );
  }

  const printedAt = status === "printed" ? new Date().toISOString() : null;
  const { data: updated, error: updateError } = await admin
    .from("print_jobs")
    .update({
      status,
      error_message: errorMessage,
      printed_at: printedAt,
    })
    .eq("id", id)
    .eq("establishment_id", auth.establishmentId)
    .select("id, status, error_message, printed_at")
    .single();

  if (updateError) {
    if (isMissingPrintSchemaError(updateError)) {
      return NextResponse.json(
        {
          error: PRINT_JOBS_MIGRATION_MESSAGE,
          migration_required: true,
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    console.error("[print-agent] Falha ao confirmar job:", updateError.message);
    return NextResponse.json(
      { error: "Falha ao confirmar o job de impressão." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  return NextResponse.json(
    { ok: true, job: updated },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}
