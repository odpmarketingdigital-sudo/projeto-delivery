import { NextResponse } from "next/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import { findPrintStation, printStationTargetLabel } from "@/lib/printSettings";
import {
  buildTestReceiptData,
  loadPrintSettings,
  renderEscPosPayload,
} from "@/lib/printQueue";
import { ESC_POS_COLUMNS } from "@/lib/escpos";

/**
 * Payload ESC/POS de teste (download/inspeção).
 *
 * GET /api/print/test?establishment_id=…&station_key=counter
 *   → binário `.bin` com os bytes crus (CP858) prontos para enviar à térmica.
 *
 * GET /api/print/test?…&format=json
 *   → `{ bytes, base64, encoding, paper_width, station, receipt }` para
 *     inspecionar o payload sem baixar o arquivo.
 *
 * Usa a configuração **salva** em `establishments.print_settings` (setores,
 * largura de bobina e modo). Não cria job na fila — para testar via agente use
 * `POST /api/print/jobs { action: "test" }`.
 */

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
  const loaded = await loadPrintSettings(adminClient, target.establishmentId);
  if (loaded.migrationPending) {
    return NextResponse.json(
      { error: loaded.warning },
      { status: 400 }
    );
  }
  if (loaded.warning) {
    return NextResponse.json({ error: loaded.warning }, { status: 400 });
  }

  const stationKey = params.get("station_key")?.trim() || "counter";
  const station = findPrintStation(loaded.settings, stationKey);
  if (!station) {
    return NextResponse.json(
      { error: "Setor de impressão não encontrado na configuração." },
      { status: 404 }
    );
  }
  if (station.mode === "browser") {
    return NextResponse.json(
      {
        error:
          "Este setor está configurado no modo navegador e não gera payload ESC/POS.",
      },
      { status: 400 }
    );
  }

  const { data: establishmentData } = await adminClient
    .from("establishments")
    .select("name")
    .eq("id", target.establishmentId)
    .maybeSingle();
  const establishmentName =
    typeof (establishmentData as { name?: unknown } | null)?.name === "string"
      ? ((establishmentData as { name: string }).name ?? "").trim() || "—"
      : "—";

  const receipt = buildTestReceiptData({
    establishmentName,
    station,
    settings: loaded.settings,
  });
  const payload = renderEscPosPayload(receipt, loaded.settings.paper_width);

  if (params.get("format") === "json") {
    return NextResponse.json(
      {
        station: {
          key: station.key,
          label: station.label,
          mode: station.mode,
          target: printStationTargetLabel(station),
        },
        paper_width: loaded.settings.paper_width,
        columns: ESC_POS_COLUMNS[loaded.settings.paper_width],
        encoding: "cp858",
        bytes: payload.bytes.byteLength,
        base64: payload.base64,
        receipt,
      },
      { status: 200 }
    );
  }

  return new NextResponse(Buffer.from(payload.bytes), {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="ipepper-escpos-${station.key}-${loaded.settings.paper_width}mm.bin"`,
      "Cache-Control": "no-store",
    },
  });
}
