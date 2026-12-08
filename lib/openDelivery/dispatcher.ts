/**
 * Despachante da integração Open Delivery (server-only).
 *
 * Responsabilidades:
 *  - **envio**: pega o pedido do iPepper, carrega a configuração da loja, monta
 *    o payload pelo adapter da versão e `POSTa` no PDV (OAuth2 `client_credentials`);
 *  - **retorno**: valida o webhook do PDV, garante idempotência por
 *    `external_event_id` e espelha o status no pedido;
 *  - **histórico**: registra TODA tentativa (enviada/recebida, sucesso/falha) em
 *    `public.open_delivery_events`.
 *
 * Nenhuma função daqui lança: integração de terceiro nunca pode derrubar o
 * checkout, a mudança de status ou o painel.
 */

import { createAdminClient } from "@/lib/supabase/server";
import { normalizeOrderStatus, type OrderStatus } from "@/lib/types";
import { getOpenDeliveryAdapter } from "./adapter";
import {
  OPEN_DELIVERY_CONFIGS_TABLE,
  OPEN_DELIVERY_EVENTS_TABLE,
  OPEN_DELIVERY_MIGRATION_FILE,
  isMissingOpenDeliverySchemaError,
  loadOpenDeliveryConfig,
} from "./config";
import { verifyOpenDeliveryWebhook } from "./signature";
import {
  OPEN_DELIVERY_EVENT_META,
  OPEN_DELIVERY_OUTBOUND_CREATED,
  OPEN_DELIVERY_OUTBOUND_TEST,
  toOpenDeliveryText,
  type OpenDeliveryConfig,
  type OpenDeliveryEventDirection,
  type OpenDeliveryEventStatus,
  type OpenDeliveryInboundEvent,
  type OpenDeliveryOrderSource,
} from "./types";

type AdminClient = ReturnType<typeof createAdminClient>;

/** Resultado de um despacho (automático ou manual). */
export interface OpenDeliveryDispatchResult {
  ok: boolean;
  /** `true` quando nada foi enviado por configuração/estado (não é falha). */
  skipped: boolean;
  /** Motivo técnico do skip (`disabled`, `not_configured`, …). */
  reason: string | null;
  httpStatus: number | null;
  error: string | null;
  durationMs: number;
  /** Linha criada em `open_delivery_events`. */
  eventId: string | null;
  externalOrderId: string | null;
}

/** Resultado do botão “Testar conexão”. */
export interface OpenDeliveryConnectionResult {
  ok: boolean;
  message: string;
  httpStatus: number | null;
  durationMs: number;
  eventId: string | null;
}

/** Resposta pronta do webhook (a rota só devolve). */
export interface OpenDeliveryInboundResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ordem do fluxo — usada para não "regredir" um pedido já avançado. */
const STATUS_RANK: Record<OrderStatus, number> = {
  pendente: 0,
  preparando: 1,
  entrega: 2,
  finalizado: 3,
  cancelado: 4,
};

function skippedResult(
  reason: string,
  detail: string | null = null
): OpenDeliveryDispatchResult {
  return {
    ok: false,
    skipped: true,
    reason,
    httpStatus: null,
    error: detail,
    durationMs: 0,
    eventId: null,
    externalOrderId: null,
  };
}

interface RecordEventInput {
  establishmentId: string;
  orderId: string | null;
  externalEventId?: string | null;
  externalOrderId?: string | null;
  direction: OpenDeliveryEventDirection;
  eventType: string;
  protocolVersion: string;
  payload: unknown;
  status: OpenDeliveryEventStatus;
  errorMessage?: string | null;
}

/**
 * Grava a tentativa em `open_delivery_events`.
 *
 * `duplicate: true` quando o índice único `(establishment_id, external_event_id)`
 * barrou um replay — o webhook responde 2xx sem reprocessar o pedido.
 */
async function recordEvent(
  admin: AdminClient,
  input: RecordEventInput
): Promise<{ id: string | null; duplicate: boolean }> {
  const { data, error } = await admin
    .from(OPEN_DELIVERY_EVENTS_TABLE)
    .insert({
      establishment_id: input.establishmentId,
      order_id: input.orderId,
      external_event_id: input.externalEventId ?? null,
      external_order_id: input.externalOrderId ?? null,
      direction: input.direction,
      event_type: input.eventType,
      protocol_version: input.protocolVersion,
      payload: input.payload ?? {},
      status: input.status,
      error_message: input.errorMessage ?? null,
    })
    .select("id")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") return { id: null, duplicate: true };
    if (!isMissingOpenDeliverySchemaError(error)) {
      console.error("[open-delivery] falha ao registrar evento", error.message);
    }
    return { id: null, duplicate: false };
  }

  const id = (data as { id?: string } | null)?.id ?? null;
  return { id, duplicate: false };
}

/** Marca o último envio aceito pelo PDV (exibido no painel). */
async function touchLastSync(
  admin: AdminClient,
  establishmentId: string
): Promise<void> {
  const { error } = await admin
    .from(OPEN_DELIVERY_CONFIGS_TABLE)
    .update({ last_sync_at: new Date().toISOString() })
    .eq("establishment_id", establishmentId);

  if (error && !isMissingOpenDeliverySchemaError(error)) {
    console.warn("[open-delivery] falha ao atualizar last_sync_at", error.message);
  }
}

/** Credenciais obrigatórias preenchidas? */
function credentialsComplete(config: OpenDeliveryConfig): boolean {
  return Boolean(
    config.baseUrl && config.clientId && config.clientSecret && config.merchantId
  );
}

/**
 * Envia um pedido do cardápio virtual ao PDV da loja.
 *
 * Chamado em background por `POST /api/orders` (`after()`) e manualmente por
 * `POST /api/open-delivery/dispatch` (reenvio quando o PDV estava fora do ar).
 * Nunca lança e nunca é aguardado no caminho crítico do checkout.
 */
export async function dispatchOrderToOpenDelivery(input: {
  establishmentId?: string | null;
  orderId: string;
}): Promise<OpenDeliveryDispatchResult> {
  try {
    const orderId = input.orderId?.trim() ?? "";
    if (!UUID_REGEX.test(orderId)) {
      return skippedResult("invalid_order_id", "Id do pedido inválido.");
    }

    const admin = createAdminClient();
    const { data: orderRow, error: orderError } = await admin
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .maybeSingle();

    if (orderError) {
      if (!isMissingOpenDeliverySchemaError(orderError)) {
        console.error(
          `[open-delivery] falha ao carregar o pedido ${orderId}`,
          orderError.message
        );
      }
      return skippedResult("order_lookup_failed", orderError.message);
    }
    if (!orderRow) return skippedResult("order_not_found");

    const order = orderRow as OpenDeliveryOrderSource;
    const establishmentId =
      toOpenDeliveryText(input.establishmentId) ??
      toOpenDeliveryText(order.establishment_id);
    if (!establishmentId) return skippedResult("establishment_not_found");

    const configLoad = await loadOpenDeliveryConfig(admin, establishmentId);
    if (configLoad.status === "migration_required") {
      return skippedResult("migration_required");
    }
    if (configLoad.status === "error") {
      return skippedResult("config_load_failed", configLoad.error);
    }
    if (configLoad.status === "missing") return skippedResult("not_configured");

    const config = configLoad.config;
    if (!config.enabled) return skippedResult("disabled");
    if (!credentialsComplete(config)) {
      return skippedResult(
        "incomplete_configuration",
        "Preencha URL da API, Client ID, Client Secret e Merchant ID."
      );
    }

    const adapter = getOpenDeliveryAdapter(config.protocolVersion);
    const payload = adapter.buildOrderPayload({
      order,
      merchantId: config.merchantId,
    });

    if (!adapter.available || !payload) {
      const reason =
        adapter.unavailableReason ?? "Versão do protocolo indisponível para envio.";
      const recorded = await recordEvent(admin, {
        establishmentId,
        orderId,
        direction: "outbound",
        eventType: OPEN_DELIVERY_OUTBOUND_CREATED,
        protocolVersion: adapter.version,
        payload: { order_id: orderId },
        status: "failed",
        errorMessage: reason,
      });
      return {
        ok: false,
        skipped: false,
        reason: "protocol_unavailable",
        httpStatus: null,
        error: reason,
        durationMs: 0,
        eventId: recorded.id,
        externalOrderId: null,
      };
    }

    const wirePayload = adapter.serializeOrderPayload(payload) ?? {};
    const attempt = await adapter.dispatchOrder(config, payload);

    const recorded = await recordEvent(admin, {
      establishmentId,
      orderId,
      direction: "outbound",
      eventType: OPEN_DELIVERY_OUTBOUND_CREATED,
      protocolVersion: adapter.version,
      payload: wirePayload,
      status: attempt.ok ? "processed" : "failed",
      externalOrderId: attempt.externalOrderId,
      errorMessage: attempt.error,
    });

    if (attempt.ok) {
      await touchLastSync(admin, establishmentId);
    } else {
      console.warn(
        `[open-delivery] pedido ${orderId} recusado pelo PDV: ${attempt.error ?? "sem detalhe"}`
      );
    }

    return {
      ok: attempt.ok,
      skipped: false,
      reason: null,
      httpStatus: attempt.httpStatus,
      error: attempt.error,
      durationMs: attempt.durationMs,
      eventId: recorded.id,
      externalOrderId: attempt.externalOrderId,
    };
  } catch (error) {
    console.error("[open-delivery] erro inesperado ao despachar o pedido", error);
    return skippedResult(
      "unexpected_error",
      error instanceof Error ? error.message : null
    );
  }
}

/**
 * “Testar conexão”: força um novo `access_token` no PDV com as credenciais
 * salvas (ignora o cache) e registra a tentativa no histórico.
 */
export async function testOpenDeliveryConnection(input: {
  establishmentId: string;
}): Promise<OpenDeliveryConnectionResult> {
  try {
    const admin = createAdminClient();
    const configLoad = await loadOpenDeliveryConfig(admin, input.establishmentId);

    if (configLoad.status === "migration_required") {
      return {
        ok: false,
        message: `As tabelas da integração ainda não existem no banco. Execute a migração ${OPEN_DELIVERY_MIGRATION_FILE} no SQL Editor do Supabase.`,
        httpStatus: null,
        durationMs: 0,
        eventId: null,
      };
    }
    if (configLoad.status === "error") {
      return {
        ok: false,
        message: configLoad.error,
        httpStatus: null,
        durationMs: 0,
        eventId: null,
      };
    }
    if (configLoad.status === "missing") {
      return {
        ok: false,
        message: "Salve a configuração antes de testar a conexão.",
        httpStatus: null,
        durationMs: 0,
        eventId: null,
      };
    }

    const config = configLoad.config;
    if (!config.baseUrl || !config.clientId || !config.clientSecret) {
      return {
        ok: false,
        message:
          "Informe a URL da API do PDV, o Client ID e o Client Secret antes de testar.",
        httpStatus: null,
        durationMs: 0,
        eventId: null,
      };
    }

    const adapter = getOpenDeliveryAdapter(config.protocolVersion);
    if (!adapter.available) {
      return {
        ok: false,
        message: adapter.unavailableReason ?? "Versão do protocolo indisponível.",
        httpStatus: null,
        durationMs: 0,
        eventId: null,
      };
    }

    const auth = await adapter.authenticate(config, { forceRefresh: true });

    // `httpStatus`/`error` só existem no ramo de falha da união.
    const authError = auth.ok ? null : auth.error;
    const authHttpStatus = auth.ok ? 200 : auth.httpStatus;

    const recorded = await recordEvent(admin, {
      establishmentId: config.establishmentId,
      orderId: null,
      direction: "outbound",
      eventType: OPEN_DELIVERY_OUTBOUND_TEST,
      protocolVersion: adapter.version,
      payload: {
        ok: auth.ok,
        http_status: authHttpStatus,
        duration_ms: auth.durationMs,
        error: authError,
      },
      status: auth.ok ? "processed" : "failed",
      errorMessage: authError,
    });

    if (!auth.ok) {
      return {
        ok: false,
        message: authError ?? "O PDV recusou a autenticação.",
        httpStatus: auth.httpStatus,
        durationMs: auth.durationMs,
        eventId: recorded.id,
      };
    }

    return {
      ok: true,
      message: `Conexão autenticada no PDV (Open Delivery ${adapter.version}).`,
      httpStatus: 200,
      durationMs: auth.durationMs,
      eventId: recorded.id,
    };
  } catch (error) {
    console.error("[open-delivery] erro inesperado no teste de conexão", error);
    return {
      ok: false,
      message: "Não foi possível testar a conexão agora.",
      httpStatus: null,
      durationMs: 0,
      eventId: null,
    };
  }
}

/**
 * `true` quando o status do evento pode sobrescrever o atual.
 *
 * O PDV é a fonte da verdade do preparo, mas eventos podem chegar fora de
 * ordem (retry, fila). Regras:
 *  - mesmo status → nada a fazer;
 *  - pedido `finalizado`/`cancelado` não volta atrás;
 *  - status anterior no fluxo (ex.: `CONFIRMED` depois de `DISPATCHED`) é
 *    ignorado para o Kanban não "regredir".
 */
export function shouldApplyInboundStatus(
  currentRaw: unknown,
  next: OrderStatus
): boolean {
  const current = normalizeOrderStatus(currentRaw);
  if (!current) return true;
  if (current === next) return false;
  if (current === "finalizado" || current === "cancelado") return false;
  return STATUS_RANK[next] >= STATUS_RANK[current];
}

/**
 * Descobre qual pedido do iPepper o evento do PDV está atualizando.
 *
 * A ordem tenta o caminho mais seguro primeiro:
 *  1. `orderExternalId` — é o id do canal de vendas (nosso UUID), quando o PDV
 *     devolve esse campo;
 *  2. `orderId` — pode ser o nosso UUID (PDVs que devolvem só ele);
 *  3. histórico `open_delivery_events`: o `external_order_id` gravado no envio
 *     (id gerado pelo PDV) aponta para o nosso pedido.
 */
async function resolveInboundOrderId(
  admin: AdminClient,
  establishmentId: string,
  event: OpenDeliveryInboundEvent
): Promise<string | null> {
  const candidates = [event.orderId, event.externalOrderId].filter(
    (value): value is string => typeof value === "string" && UUID_REGEX.test(value)
  );

  for (const candidate of candidates) {
    const { data } = await admin
      .from("orders")
      .select("id")
      .eq("id", candidate)
      .eq("establishment_id", establishmentId)
      .maybeSingle();
    const id = (data as { id?: string } | null)?.id;
    if (id) return id;
  }

  if (event.externalOrderId) {
    const { data, error } = await admin
      .from(OPEN_DELIVERY_EVENTS_TABLE)
      .select("order_id")
      .eq("establishment_id", establishmentId)
      .eq("external_order_id", event.externalOrderId)
      .not("order_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error && !isMissingOpenDeliverySchemaError(error)) {
      console.error(
        "[open-delivery] falha ao procurar pedido pelo id externo",
        error.message
      );
    }

    const id = (data as { order_id?: string | null } | null)?.order_id;
    if (id) return id;
  }

  return null;
}

/** Marca um evento já registrado como falho (auditoria). */
async function markEventFailed(
  admin: AdminClient,
  eventId: string | null,
  message: string
): Promise<void> {
  if (!eventId) return;
  const { error } = await admin
    .from(OPEN_DELIVERY_EVENTS_TABLE)
    .update({ status: "failed", error_message: message })
    .eq("id", eventId);

  if (error && !isMissingOpenDeliverySchemaError(error)) {
    console.warn("[open-delivery] falha ao atualizar evento", error.message);
  }
}

/**
 * Webhook de retorno do PDV (`POST /api/open-delivery/events?establishment_id=`).
 *
 * Regras de robustez (o PDV não pode desistir de avisar a loja):
 *  - falha de infraestrutura → **2xx** com `processed: false` (nada de 5xx que
 *    entraria em retry infinito);
 *  - assinatura/token inválido → **401** (código explícito, para o parceiro);
 *  - estabelecimento sem configuração → **404** (URL errada no PDV);
 *  - pedido ainda não encontrado → **404** (o PDV pode repetir a entrega);
 *  - replay (mesmo `external_event_id`) → **200** `{ duplicate: true }`.
 */
export async function handleInboundOpenDeliveryEvent(input: {
  establishmentId: string;
  rawBody: string;
  headers: Headers;
  url: URL;
}): Promise<OpenDeliveryInboundResult> {
  try {
    const admin = createAdminClient();
    const configLoad = await loadOpenDeliveryConfig(admin, input.establishmentId);

    if (configLoad.status === "migration_required") {
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "migration_required" },
      };
    }
    if (configLoad.status === "error") {
      console.error(
        "[open-delivery] webhook sem configuração legível",
        configLoad.error
      );
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "config_load_failed" },
      };
    }
    if (configLoad.status === "missing") {
      return {
        httpStatus: 404,
        body: {
          ok: false,
          error:
            "Integração Open Delivery não configurada para este estabelecimento.",
        },
      };
    }

    const config = configLoad.config;

    if (!config.enabled) {
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "integration_disabled" },
      };
    }

    // Sem segredo o evento não pode ser autenticado: não processamos (fail
    // closed), mas respondemos 2xx para o PDV não ficar em retry.
    if (!config.webhookSecret) {
      console.warn(
        "[open-delivery] webhook recebido sem segredo de retorno configurado",
        { establishmentId: input.establishmentId }
      );
      return {
        httpStatus: 200,
        body: {
          ok: true,
          processed: false,
          reason: "webhook_secret_not_configured",
        },
      };
    }

    const signature = verifyOpenDeliveryWebhook({
      secret: config.webhookSecret,
      rawBody: input.rawBody,
      headers: input.headers,
      url: input.url,
    });
    if (!signature.ok) {
      return { httpStatus: 401, body: { ok: false, error: signature.error } };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody) as unknown;
    } catch {
      return {
        httpStatus: 400,
        body: { ok: false, error: "Corpo inválido (JSON esperado)." },
      };
    }

    const adapter = getOpenDeliveryAdapter(config.protocolVersion);
    const event = adapter.parseInboundEvent(payload);
    if (!event) {
      console.warn("[open-delivery] evento desconhecido recebido do PDV", {
        establishmentId: input.establishmentId,
      });
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "unsupported_event" },
      };
    }

    const orderId = await resolveInboundOrderId(
      admin,
      input.establishmentId,
      event
    );
    if (!orderId) {
      console.warn("[open-delivery] evento sem pedido correspondente", {
        establishmentId: input.establishmentId,
        event: event.rawEventType,
        externalOrderId: event.externalOrderId,
        orderId: event.orderId,
      });
      return {
        httpStatus: 404,
        body: {
          ok: false,
          error: "Pedido não encontrado para este evento.",
          event: event.rawEventType,
        },
      };
    }

    const recorded = await recordEvent(admin, {
      establishmentId: input.establishmentId,
      orderId,
      externalEventId: event.eventId,
      externalOrderId: event.externalOrderId,
      direction: "inbound",
      eventType: event.eventType,
      protocolVersion: adapter.version,
      payload,
      status: "processed",
    });

    if (recorded.duplicate) {
      return { httpStatus: 200, body: { ok: true, duplicate: true } };
    }

    const { data: orderRow, error: orderError } = await admin
      .from("orders")
      .select("id, status")
      .eq("id", orderId)
      .maybeSingle();

    if (orderError || !orderRow) {
      const message = orderError?.message ?? "Pedido não encontrado.";
      await markEventFailed(admin, recorded.id, message);
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "order_lookup_failed" },
      };
    }

    const currentStatus = (orderRow as { status?: unknown }).status;
    if (!shouldApplyInboundStatus(currentStatus, event.status)) {
      return {
        httpStatus: 200,
        body: {
          ok: true,
          processed: false,
          reason: "status_unchanged",
          status: normalizeOrderStatus(currentStatus),
        },
      };
    }

    const updatedAt = new Date().toISOString();
    const update: Record<string, unknown> = {
      status: event.status,
      updated_at: updatedAt,
    };
    if (event.status === "cancelado") {
      update.cancellation_reason = "Cancelado pelo PDV (Open Delivery)";
    }

    let { error: updateError } = await admin
      .from("orders")
      .update(update)
      .eq("id", orderId)
      .eq("establishment_id", input.establishmentId);

    // Base legada sem `cancellation_reason`: aplica só o status.
    if (updateError && /cancellation_reason/i.test(updateError.message ?? "")) {
      const retry = await admin
        .from("orders")
        .update({ status: event.status, updated_at: updatedAt })
        .eq("id", orderId)
        .eq("establishment_id", input.establishmentId);
      updateError = retry.error;
    }

    if (updateError) {
      console.error(
        `[open-delivery] falha ao atualizar o pedido ${orderId}`,
        updateError.message
      );
      await markEventFailed(admin, recorded.id, updateError.message);
      return {
        httpStatus: 200,
        body: { ok: true, processed: false, reason: "order_update_failed" },
      };
    }

    return {
      httpStatus: 200,
      body: {
        ok: true,
        processed: true,
        order_id: orderId,
        status: event.status,
        event: event.eventType,
        event_label: OPEN_DELIVERY_EVENT_META[event.eventType].label,
      },
    };
  } catch (error) {
    console.error("[open-delivery] erro inesperado no webhook do PDV", error);
    return {
      httpStatus: 200,
      body: { ok: true, processed: false, reason: "unexpected_error" },
    };
  }
}
