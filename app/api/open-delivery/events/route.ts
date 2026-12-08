import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  OPEN_DELIVERY_EVENTS_TABLE,
  OPEN_DELIVERY_MIGRATION_HINT,
  isMissingOpenDeliverySchemaError,
} from "@/lib/openDelivery/config";
import { handleInboundOpenDeliveryEvent } from "@/lib/openDelivery/dispatcher";

/**
 * /api/open-delivery/events
 *
 *  - `POST` (público) → **webhook do PDV**: recebe as mudanças de status,
 *    valida assinatura/token, garante idempotência por `external_event_id` e
 *    atualiza o pedido no iPepper. A loja é identificada por
 *    `?establishment_id=<uuid>` (a URL exibida no painel já vem assim).
 *  - `GET` (sessão) → últimos eventos (enviados e recebidos) da loja, para a
 *    lista do card de Integrações.
 *
 * O `POST` é público porque quem chama é o PDV: a autenticação é o segredo de
 * retorno da loja (`lib/openDelivery/signature.ts`), não a sessão do painel.
 */

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Corpo maior que isso é recusado (protege a loja). */
const MAX_BODY_BYTES = 256 * 1024;

const MAX_LIMIT = 50;

/** Colunas exibidas no histórico (sem o payload completo). */
const EVENT_COLUMNS =
  "id, order_id, external_event_id, external_order_id, direction, event_type, " +
  "protocol_version, status, error_message, created_at";

/**
 * GET /api/open-delivery/events?establishment_id=...&limit=10
 * Histórico das últimas trocas de evento com o PDV.
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const params = new URL(request.url).searchParams;
  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    params.get("establishment_id")
  );
  if ("response" in resolved) return resolved.response;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    resolved.id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao histórico desta loja." },
      { status: 403 }
    );
  }

  const requested = Number(params.get("limit") ?? 10);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(requested)))
    : 10;

  const adminClient = createAdminClient();
  const { data, error } = await adminClient
    .from(OPEN_DELIVERY_EVENTS_TABLE)
    .select(EVENT_COLUMNS)
    .eq("establishment_id", resolved.id)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    if (isMissingOpenDeliverySchemaError(error)) {
      return NextResponse.json({
        events: [],
        migration_required: true,
        warning: OPEN_DELIVERY_MIGRATION_HINT,
      });
    }
    console.error("[open-delivery] falha ao listar eventos", error.message);
    return NextResponse.json(
      { error: "Não foi possível carregar os eventos da integração." },
      { status: 500 }
    );
  }

  return NextResponse.json({
    events: data ?? [],
    migration_required: false,
  });
}

/**
 * POST /api/open-delivery/events?establishment_id=<uuid>
 * Webhook do PDV (público). Toda a lógica fica em
 * `handleInboundOpenDeliveryEvent` — a rota só valida a loja e o tamanho.
 */
export async function POST(request: Request) {
  const url = new URL(request.url);
  const establishmentId = url.searchParams.get("establishment_id")?.trim() ?? "";

  if (!UUID_REGEX.test(establishmentId)) {
    return NextResponse.json(
      {
        error:
          "Parâmetro establishment_id ausente ou inválido. Use a URL de retorno exibida no painel (Integrações → Open Delivery).",
      },
      { status: 400 }
    );
  }

  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "Corpo da requisição acima do limite permitido." },
      { status: 413 }
    );
  }

  const result = await handleInboundOpenDeliveryEvent({
    establishmentId,
    rawBody,
    headers: request.headers,
    url,
  });

  return NextResponse.json(result.body, { status: result.httpStatus });
}
