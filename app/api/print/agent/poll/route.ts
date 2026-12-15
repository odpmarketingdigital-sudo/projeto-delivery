import { NextResponse } from "next/server";
import { authenticatePrintAgent } from "@/lib/printAgent";
import {
  isMissingPrintSchemaError,
  PRINT_JOBS_MIGRATION_MESSAGE,
} from "@/lib/printQueue";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * Polling do agente de impressão local (Windows/.exe).
 *
 * POST /api/print/agent/poll
 *   Headers: `Authorization: Bearer <token do agente>` (ou `x-print-agent-token`)
 *   Body opcional: `{ limit?: number, station_keys?: string[] }`
 *   → `{ jobs: PrintAgentJob[], server_time }`
 *
 * Só devolve jobs `pending` da loja autenticada, em ordem de chegada. O agente
 * envia cada `payload_base64` à impressora e confirma em
 * `POST /api/print/agent/ack` com `printed` ou `error`. A rota usa a service
 * role apenas no servidor; o executável nunca recebe essa chave.
 */

const MAX_LIMIT = 100;
const MAX_STATION_KEYS = 32;
const MAX_STATION_KEY_LENGTH = 64;

const JOB_SELECT =
  "id, order_id, station_key, mode, printer_host, printer_port, paper_width, job_type, payload_base64, created_at";

async function readOptionalJsonBody(
  request: Request
): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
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

  const body = await readOptionalJsonBody(request);
  if (!body) {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const rawLimit =
    typeof body.limit === "number"
      ? body.limit
      : typeof body.limit === "string"
        ? Number(body.limit)
        : 20;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
    : 20;

  const stationKeys = Array.from(
    new Set(
      (Array.isArray(body.station_keys) ? body.station_keys : [])
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(
          (value) => value.length > 0 && value.length <= MAX_STATION_KEY_LENGTH
        )
        .slice(0, MAX_STATION_KEYS)
    )
  );

  const admin = createAdminClient();
  let query = admin
    .from("print_jobs")
    .select(JOB_SELECT)
    .eq("establishment_id", auth.establishmentId)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(limit);

  if (stationKeys.length > 0) {
    query = query.in("station_key", stationKeys);
  }

  const { data, error } = await query;

  if (error) {
    if (isMissingPrintSchemaError(error)) {
      return NextResponse.json(
        {
          error: PRINT_JOBS_MIGRATION_MESSAGE,
          migration_required: true,
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    console.error("[print-agent] Falha ao buscar jobs:", error.message);
    return NextResponse.json(
      { error: "Falha ao buscar os jobs de impressão." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  return NextResponse.json(
    {
      jobs: Array.isArray(data) ? data : [],
      server_time: new Date().toISOString(),
    },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}
