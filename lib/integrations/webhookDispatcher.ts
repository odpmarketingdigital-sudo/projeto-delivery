/**
 * Despachante do webhook de pedidos (server-only).
 *
 * Responsabilidades:
 *  - carregar a configuração da loja (`webhook_enabled`, URL, segredo, eventos);
 *  - ignorar pedidos de RETIRADA (o recurso é só para entregas);
 *  - assinar o corpo com HMAC-SHA256 (`X-Ipepper-Signature`);
 *  - enviar com timeout curto e sem seguir redirecionamentos (SSRF);
 *  - registrar o resultado em `public.webhook_deliveries` para auditoria.
 *
 * Nenhuma função daqui lança exceção: falhas de integração nunca podem
 * derrubar o checkout ou a mudança de status do pedido.
 */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/server";
import {
  buildOrderWebhookPayload,
  buildWebhookTestPayload,
  resolveWebhookDeliveryType,
  type OrderWebhookPayload,
  type WebhookEstablishment,
  type WebhookOrderSource,
} from "./orderWebhookPayload";
import {
  normalizeWebhookEvents,
  normalizeWebhookUrl,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_DISCONNECT_EVENT,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TEST_EVENT,
  WEBHOOK_TIMESTAMP_HEADER,
  type WebhookEvent,
} from "./webhookEvents";

type AdminClient = ReturnType<typeof createAdminClient>;

/** Timeout de cada tentativa de entrega. */
export const WEBHOOK_TIMEOUT_MS = 8_000;

/** Corpo maior que isso é recusado (protege a loja e o parceiro). */
export const WEBHOOK_MAX_PAYLOAD_BYTES = 256 * 1024;

/** Tabela de auditoria usada por todos os envios. */
export const WEBHOOK_DELIVERIES_TABLE = "webhook_deliveries";

/** Configuração efetiva da loja (já normalizada). */
export interface WebhookStoreConfig {
  establishmentId: string;
  enabled: boolean;
  /** URL normalizada ou `null` quando ausente/inválida. */
  url: string | null;
  secret: string | null;
  events: WebhookEvent[];
  establishment: WebhookEstablishment;
  updatedAt: string | null;
  /** `true` quando a loja já configurou URL e segredo. */
  ready: boolean;
}

/** Resultado de uma tentativa de envio (real, teste ou reenvio). */
export interface WebhookAttemptResult {
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  durationMs: number;
  /** Id do registro em `webhook_deliveries` (null se nem chegou a enviar). */
  deliveryId: string | null;
}

/** Segredo novo no formato `whsec_<48 hex>`. */
export function createWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString("hex")}`;
}

/**
 * Assinatura no formato `sha256=<hex>` calculada sobre `${timestamp}.${body}`.
 * O timestamp entra na assinatura para o parceiro recusar replays.
 */
export function signWebhookPayload(
  secret: string,
  timestamp: string,
  rawBody: string
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
}

function toText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Coluna/tabela ainda não migrada? (bases legadas) */
function isMissingSchemaError(
  error: { message?: string | null } | null | undefined
): boolean {
  const message = error?.message ?? "";
  return /does not exist|could not find|schema cache/i.test(message);
}

/** Nome da migração que cria a configuração e a tabela de entregas. */
export const WEBHOOK_MIGRATION_FILE = "20261127000001_create_order_webhooks.sql";

/**
 * SQL idempotente das colunas da loja — devolvido nas respostas quando o banco
 * ainda não recebeu a migração (mesmo padrão de `/api/establishment`).
 */
export const WEBHOOK_COLUMNS_SQL =
  "alter table public.establishments add column if not exists webhook_enabled boolean not null default false, add column if not exists webhook_url text, add column if not exists webhook_secret text, add column if not exists webhook_events text[] not null default array['order.created','order.accepted','order.ready']::text[], add column if not exists webhook_updated_at timestamptz;";

/** Erro do PostgREST indicando que as colunas `webhook_*` não existem. */
export function isMissingWebhookColumnError(
  error: { message?: string | null } | null | undefined
): boolean {
  const message = error?.message ?? "";
  return /webhook_/i.test(message) && isMissingSchemaError(error);
}

/**
 * Carrega e normaliza a configuração de webhook da loja.
 * Retorna `null` quando a loja não existe ou a consulta falhou.
 */
export async function loadWebhookConfig(
  admin: AdminClient,
  establishmentId: string
): Promise<WebhookStoreConfig | null> {
  const { data, error } = await admin
    .from("establishments")
    .select("*")
    .eq("id", establishmentId)
    .maybeSingle();

  if (error) {
    if (!isMissingSchemaError(error)) {
      console.error("[webhooks] falha ao carregar loja", error.message);
    }
    return null;
  }
  if (!data) return null;

  const row = data as Record<string, unknown>;
  const urlValidation = normalizeWebhookUrl(row.webhook_url);
  const secret = toText(row.webhook_secret);

  return {
    establishmentId,
    enabled: row.webhook_enabled === true,
    url: urlValidation.ok ? urlValidation.url : null,
    secret,
    events: normalizeWebhookEvents(row.webhook_events),
    establishment: {
      id: establishmentId,
      name: toText(row.name),
      slug: toText(row.slug),
      whatsapp: toText(row.whatsapp),
      phone: toText(row.phone) ?? toText(row.phone_number),
    },
    updatedAt: toText(row.webhook_updated_at),
    ready: urlValidation.ok && Boolean(secret),
  };
}

/** Grava a tentativa em `webhook_deliveries` (ignora bases sem a tabela). */
async function recordDelivery(
  admin: AdminClient,
  input: {
    deliveryId: string;
    establishmentId: string;
    orderId: string | null;
    event: string;
    targetUrl: string;
    ok: boolean;
    httpStatus: number | null;
    durationMs: number;
    payload: OrderWebhookPayload;
    responseBody: string | null;
    errorMessage: string | null;
    isTest: boolean;
    attempt: number;
  }
): Promise<void> {
  const { error } = await admin.from(WEBHOOK_DELIVERIES_TABLE).insert({
    id: input.deliveryId,
    establishment_id: input.establishmentId,
    order_id: input.orderId,
    event: input.event,
    target_url: input.targetUrl,
    status: input.ok ? "success" : "failed",
    http_status: input.httpStatus,
    duration_ms: input.durationMs,
    attempt: input.attempt,
    is_test: input.isTest,
    payload: input.payload,
    response_body: input.responseBody,
    error_message: input.errorMessage,
  });

  if (error && !isMissingSchemaError(error)) {
    console.error("[webhooks] falha ao registrar entrega", error.message);
  }
}

/**
 * Envia o payload assinado e registra o resultado.
 * Nunca lança: erros de rede/timeout viram `{ ok: false, error }`.
 */
async function deliverWebhook(
  admin: AdminClient,
  config: WebhookStoreConfig,
  input: {
    event: string;
    orderId: string | null;
    payload: OrderWebhookPayload;
    isTest: boolean;
    attempt?: number;
  }
): Promise<WebhookAttemptResult> {
  const url = config.url;
  const secret = config.secret;

  if (!url || !secret) {
    return {
      ok: false,
      httpStatus: null,
      error: "Configure a URL e o segredo do webhook antes de enviar.",
      durationMs: 0,
      deliveryId: null,
    };
  }

  const rawBody = JSON.stringify(input.payload);
  if (rawBody.length > WEBHOOK_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      httpStatus: null,
      error: `Payload acima do limite de ${WEBHOOK_MAX_PAYLOAD_BYTES} bytes.`,
      durationMs: 0,
      deliveryId: null,
    };
  }

  const deliveryId = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(secret, timestamp, rawBody);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  const startedAt = Date.now();

  let httpStatus: number | null = null;
  let responseBody: string | null = null;
  let errorMessage: string | null = null;
  let ok = false;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "iPepper-Webhooks/1.0",
        [WEBHOOK_EVENT_HEADER]: input.event,
        [WEBHOOK_DELIVERY_HEADER]: deliveryId,
        [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
        [WEBHOOK_SIGNATURE_HEADER]: `sha256=${signature}`,
      },
      body: rawBody,
      signal: controller.signal,
      cache: "no-store",
      // Não segue redirecionamentos: evita que um 302 leve o POST a um alvo interno.
      redirect: "manual",
    });

    httpStatus = response.status;
    const text = await response.text().catch(() => "");
    responseBody = text ? text.slice(0, 2000) : null;
    ok = response.status >= 200 && response.status < 300;
    if (!ok) {
      errorMessage =
        response.status >= 300 && response.status < 400
          ? `Redirecionamento não permitido (HTTP ${response.status}).`
          : `O parceiro respondeu HTTP ${response.status}.`;
    }
  } catch (error) {
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && /abort/i.test(error.name + error.message));
    errorMessage = aborted
      ? `Tempo limite de ${WEBHOOK_TIMEOUT_MS} ms excedido.`
      : error instanceof Error
        ? error.message
        : "Falha de rede ao enviar o webhook.";
  } finally {
    clearTimeout(timer);
  }

  const durationMs = Date.now() - startedAt;

  await recordDelivery(admin, {
    deliveryId,
    establishmentId: config.establishmentId,
    orderId: input.orderId,
    event: input.event,
    targetUrl: url,
    ok,
    httpStatus,
    durationMs,
    payload: input.payload,
    responseBody,
    errorMessage,
    isTest: input.isTest,
    attempt: input.attempt ?? 1,
  });

  return { ok, httpStatus, error: errorMessage, durationMs, deliveryId };
}

function attemptError(message: string): WebhookAttemptResult {
  return {
    ok: false,
    httpStatus: null,
    error: message,
    durationMs: 0,
    deliveryId: null,
  };
}

/**
 * Dispara um evento de pedido para o parceiro da loja.
 *
 * Chamado em background pelos handlers (`after()`), portanto NUNCA lança e
 * nunca deve ser aguardado no caminho crítico do checkout. Ignora:
 *  - pedidos de retirada;
 *  - loja com webhook desligado/incompleto;
 *  - evento não assinado pela loja.
 */
export async function dispatchOrderWebhook(input: {
  establishmentId?: string | null;
  orderId: string;
  event: WebhookEvent;
}): Promise<void> {
  try {
    const admin = createAdminClient();

    const { data: orderRow, error } = await admin
      .from("orders")
      .select("*")
      .eq("id", input.orderId)
      .maybeSingle();

    if (error) {
      if (!isMissingSchemaError(error)) {
        console.error(
          `[webhooks:${input.event}] falha ao carregar pedido ${input.orderId}:`,
          error.message
        );
      }
      return;
    }
    if (!orderRow) return;

    const order = orderRow as WebhookOrderSource & {
      establishment_id?: unknown;
    };
    const establishmentId =
      toText(input.establishmentId) ?? toText(order.establishment_id);
    if (!establishmentId) return;

    // Retirada no balcão não é responsabilidade do parceiro de entrega.
    if (resolveWebhookDeliveryType(order) === "retirada") return;

    const config = await loadWebhookConfig(admin, establishmentId);
    if (!config || !config.enabled || !config.ready) return;
    if (!config.events.includes(input.event)) return;

    const payload = buildOrderWebhookPayload({
      event: input.event,
      order,
      establishment: config.establishment,
      eventId: randomUUID(),
    });

    const result = await deliverWebhook(admin, config, {
      event: input.event,
      orderId: toText(order.id),
      payload,
      isTest: false,
    });

    if (!result.ok) {
      console.warn(
        `[webhooks:${input.event}] entrega falhou (pedido ${input.orderId}): ${result.error}`
      );
    }
  } catch (error) {
    console.error("[webhooks] erro inesperado ao despachar evento", error);
  }
}

/**
 * Envia o evento de teste (`order.test`) com dados fictícios.
 * Exige apenas URL e segredo salvos — não é preciso ligar o webhook antes.
 */
export async function sendWebhookTest(input: {
  establishmentId: string;
}): Promise<WebhookAttemptResult> {
  try {
    const admin = createAdminClient();
    const config = await loadWebhookConfig(admin, input.establishmentId);
    if (!config) return attemptError("Estabelecimento não encontrado.");
    if (!config.url) {
      return attemptError("Salve uma URL HTTPS válida antes de enviar o teste.");
    }
    if (!config.secret) {
      return attemptError("Gere o segredo de assinatura antes de enviar o teste.");
    }

    const payload = buildWebhookTestPayload({
      establishment: config.establishment,
      eventId: randomUUID(),
    });

    return await deliverWebhook(admin, config, {
      event: WEBHOOK_TEST_EVENT,
      orderId: null,
      payload,
      isTest: true,
    });
  } catch (error) {
    console.error("[webhooks] erro inesperado no teste", error);
    return attemptError("Não foi possível enviar o teste agora.");
  }
}

/**
 * Reenvia uma entrega já registrada (mesmo payload, novo `X-Ipepper-Delivery`
 * e nova assinatura). Útil quando o parceiro estava fora do ar.
 */
export async function resendWebhookDelivery(input: {
  establishmentId: string;
  deliveryId: string;
}): Promise<WebhookAttemptResult> {
  try {
    const admin = createAdminClient();

    const { data, error } = await admin
      .from(WEBHOOK_DELIVERIES_TABLE)
      .select("*")
      .eq("id", input.deliveryId)
      .eq("establishment_id", input.establishmentId)
      .maybeSingle();

    if (error) {
      if (isMissingSchemaError(error)) {
        return attemptError(
          "A tabela de entregas ainda não existe. Execute a migração 20261127000001_create_order_webhooks.sql."
        );
      }
      return attemptError(error.message);
    }
    if (!data) return attemptError("Entrega não encontrada para esta loja.");

    const row = data as Record<string, unknown>;

    // Linhas `skipped` são registro de auditoria (ex.: desconexão da
    // integração): não existe pedido para reenviar ao parceiro.
    if (row.status === "skipped") {
      return attemptError(
        "Este registro é apenas histórico (integração desconectada) e não pode ser reenviado."
      );
    }

    const payload = row.payload as OrderWebhookPayload | null;
    if (!payload || typeof payload !== "object") {
      return attemptError("Payload da entrega indisponível para reenvio.");
    }

    const config = await loadWebhookConfig(admin, input.establishmentId);
    if (!config) return attemptError("Estabelecimento não encontrado.");
    if (!config.url || !config.secret) {
      return attemptError("Webhook sem URL/segredo configurados.");
    }

    const previousAttempt = Number(row.attempt);
    const attempt = Number.isFinite(previousAttempt)
      ? Math.max(2, previousAttempt + 1)
      : 2;

    return await deliverWebhook(admin, config, {
      event: typeof row.event === "string" ? row.event : payload.event,
      orderId: toText(row.order_id),
      payload,
      isTest: row.is_test === true,
      attempt,
    });
  } catch (error) {
    console.error("[webhooks] erro inesperado no reenvio", error);
    return attemptError("Não foi possível reenviar a entrega agora.");
  }
}

/** Registro local da desconexão em `webhook_deliveries` (ignora bases sem a tabela). */
async function recordDisconnect(
  admin: AdminClient,
  input: {
    establishmentId: string;
    previousUrl: string | null;
    disconnectedAt: string;
  }
): Promise<void> {
  const { error } = await admin.from(WEBHOOK_DELIVERIES_TABLE).insert({
    id: randomUUID(),
    establishment_id: input.establishmentId,
    order_id: null,
    event: WEBHOOK_DISCONNECT_EVENT,
    target_url: input.previousUrl ?? "",
    status: "skipped",
    http_status: null,
    duration_ms: 0,
    attempt: 1,
    is_test: false,
    payload: {
      reason: "manual_disconnect",
      disconnected_at: input.disconnectedAt,
      previous_url: input.previousUrl,
    },
    response_body: null,
    error_message: null,
  });

  if (error && !isMissingSchemaError(error)) {
    console.error("[webhooks] falha ao registrar desconexão", error.message);
  }
}

/** Resultado da desconexão do webhook. */
export type WebhookDisconnectResult =
  | { ok: true; config: WebhookStoreConfig }
  | { ok: false; status: number; error: string; migrationRequired?: boolean };

/**
 * Desconecta a integração com o sistema de entregas.
 *
 * Limpa apenas o vínculo: `webhook_enabled = false`, `webhook_url` e
 * `webhook_secret` viram `NULL` (a URL e o segredo antigos deixam de valer
 * imediatamente). A preferência de eventos (`webhook_events`), o histórico de
 * `webhook_deliveries` e todos os pedidos da loja continuam intactos — a
 * desconexão fica registrada no histórico como `integration.disconnected`.
 */
export async function disconnectWebhookConfig(input: {
  establishmentId: string;
}): Promise<WebhookDisconnectResult> {
  try {
    const admin = createAdminClient();
    const current = await loadWebhookConfig(admin, input.establishmentId);
    if (!current) {
      return { ok: false, status: 404, error: "Estabelecimento não encontrado." };
    }

    const disconnectedAt = new Date().toISOString();

    const { error } = await admin
      .from("establishments")
      .update({
        webhook_enabled: false,
        webhook_url: null,
        webhook_secret: null,
        webhook_updated_at: disconnectedAt,
      })
      .eq("id", input.establishmentId);

    if (error) {
      if (isMissingWebhookColumnError(error)) {
        return {
          ok: false,
          status: 400,
          error: `As colunas de webhook ainda não existem no banco. Execute a migração ${WEBHOOK_MIGRATION_FILE}.`,
          migrationRequired: true,
        };
      }
      console.error("[webhooks] falha ao desconectar", error.message);
      return { ok: false, status: 500, error: "Não foi possível desconectar a integração." };
    }

    await recordDisconnect(admin, {
      establishmentId: input.establishmentId,
      previousUrl: current.url,
      disconnectedAt,
    });

    return {
      ok: true,
      config: {
        ...current,
        enabled: false,
        url: null,
        secret: null,
        updatedAt: disconnectedAt,
        ready: false,
      },
    };
  } catch (error) {
    console.error("[webhooks] erro inesperado ao desconectar", error);
    return { ok: false, status: 500, error: "Não foi possível desconectar a integração." };
  }
}


