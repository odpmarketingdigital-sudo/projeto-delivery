import { NextResponse } from "next/server";
import { authenticatePrintAgent } from "@/lib/printAgent";
import {
  enabledPrintStations,
  findPrintStation,
  type PrintSettings,
  type PrintStation,
} from "@/lib/printSettings";
import {
  enqueueTestPrintJob,
  isMissingPrintSchemaError,
  loadPrintSettings,
  PRINT_JOBS_MIGRATION_MESSAGE,
} from "@/lib/printQueue";
import { createAdminClient } from "@/lib/supabase/server";

/**
 * Cupom de teste ESC/POS disparado pelo **próprio agente** (ícone da bandeja).
 *
 * POST /api/print/agent/test
 *   Headers: `Authorization: Bearer <token do agente>` (ou `x-print-agent-token`)
 *   Body opcional: `{ station_key?: string }`
 *   → `{ queued, station_key, station_label, job_id, fallback, warning }`
 *
 * Diferente de `POST /api/print/jobs { action: "test" }` (que exige sessão do
 * painel), aqui a autenticação é o token do agente: o teste só enfileira para a
 * loja do próprio token. Sem `station_key`, escolhe o Balcão/Caixa ativo e, na
 * falta dele, o primeiro setor ativo que não esteja no modo navegador.
 */

const MAX_STATION_KEY_LENGTH = 64;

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

function pickTestStation(
  settings: PrintSettings,
  requestedKey: string
): PrintStation | null {
  if (requestedKey) return findPrintStation(settings, requestedKey);
  const candidates = enabledPrintStations(settings).filter(
    (station) => station.mode !== "browser"
  );
  return (
    candidates.find((station) => station.key === "counter") ??
    candidates[0] ??
    null
  );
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

  const requestedKey =
    typeof body.station_key === "string"
      ? body.station_key.trim().slice(0, MAX_STATION_KEY_LENGTH)
      : "";

  const admin = createAdminClient();
  const loaded = await loadPrintSettings(admin, auth.establishmentId);
  if (loaded.migrationPending) {
    return NextResponse.json(
      {
        error: loaded.warning ?? PRINT_JOBS_MIGRATION_MESSAGE,
        migration_required: true,
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  if (loaded.warning) {
    return NextResponse.json(
      { error: loaded.warning },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const station = pickTestStation(loaded.settings, requestedKey);
  if (!station) {
    return NextResponse.json(
      {
        error: requestedKey
          ? `Setor de impressão "${requestedKey}" não encontrado na configuração da loja.`
          : "Nenhum setor de impressão ativo na loja. Configure em Impressão e Agente local.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  if (!station.enabled) {
    return NextResponse.json(
      { error: `Ative o setor "${station.label}" antes de testar a impressão.` },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  if (station.mode === "browser") {
    return NextResponse.json(
      {
        error: `O setor "${station.label}" está no modo navegador; o teste pelo agente exige rede ou USB.`,
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const outcome = await enqueueTestPrintJob({
    establishmentId: auth.establishmentId,
    stationKey: station.key,
  });

  if (outcome.queued === 0 || outcome.jobs.length === 0) {
    const message = outcome.warning ?? "Falha ao enfileirar o cupom de teste.";
    if (isMissingPrintSchemaError({ message })) {
      return NextResponse.json(
        { error: PRINT_JOBS_MIGRATION_MESSAGE, migration_required: true },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    console.error("[print-agent] Falha ao enfileirar teste:", message);
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }

  return NextResponse.json(
    {
      queued: outcome.queued,
      job_id: outcome.jobs[0]?.id ?? null,
      station_key: station.key,
      station_label: station.label,
      fallback: false,
      warning: null,
    },
    { status: 201, headers: { "Cache-Control": "no-store" } }
  );
}
