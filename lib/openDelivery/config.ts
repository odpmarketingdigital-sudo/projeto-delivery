/**
 * Persistência da integração Open Delivery (server-only).
 *
 * Duas tabelas criadas pela migration `20261204000001`:
 *  - `public.open_delivery_configs`: 1 linha por loja (credenciais do PDV,
 *    versão do protocolo, ambiente e segredo do webhook de retorno);
 *  - `public.open_delivery_events`: histórico de eventos enviados (outbound) e
 *    recebidos (inbound), com `external_event_id` único por loja para
 *    idempotência.
 *
 * Bases que ainda não rodaram a migration não quebram a tela: a leitura devolve
 * `status: "migration_required"` e as rotas respondem com um aviso + o nome do
 * arquivo SQL (`OPEN_DELIVERY_MIGRATION_FILE`).
 */

import { randomBytes } from "node:crypto";
import type { createAdminClient } from "@/lib/supabase/server";
import {
  OPEN_DELIVERY_DEFAULT_ENVIRONMENT,
  OPEN_DELIVERY_DEFAULT_PROTOCOL_VERSION,
  OPEN_DELIVERY_OUTBOUND_DISCONNECTED,
  OPEN_DELIVERY_PROTOCOL_VERSION_META,
  normalizeOpenDeliveryBaseUrl,
  normalizeOpenDeliveryEnvironment,
  normalizeOpenDeliveryProtocolVersion,
  toOpenDeliveryText,
  type OpenDeliveryConfig,
  type OpenDeliveryEnvironment,
  type OpenDeliveryProtocolVersion,
} from "./types";

type AdminClient = ReturnType<typeof createAdminClient>;

/** Tabela de configuração (1 linha por estabelecimento). */
export const OPEN_DELIVERY_CONFIGS_TABLE = "open_delivery_configs";

/** Tabela de histórico de eventos. */
export const OPEN_DELIVERY_EVENTS_TABLE = "open_delivery_events";

/** Migration que cria as tabelas desta integração. */
export const OPEN_DELIVERY_MIGRATION_FILE =
  "20261204000001_create_open_delivery.sql";

/** Aviso devolvido nas respostas quando a migration não rodou. */
export const OPEN_DELIVERY_MIGRATION_HINT =
  `Execute a migração ${OPEN_DELIVERY_MIGRATION_FILE} no SQL Editor do Supabase ` +
  `para criar as tabelas public.open_delivery_configs e public.open_delivery_events.`;

/** Prefixo do segredo gerado para o webhook de retorno do PDV. */
export const OPEN_DELIVERY_WEBHOOK_SECRET_PREFIX = "odsec_";

/** Colunas lidas da configuração. */
const CONFIG_COLUMNS =
  "establishment_id, enabled, protocol_version, environment, base_url, " +
  "client_id, client_secret, merchant_id, webhook_secret, last_sync_at, updated_at";

/** Segredo novo no formato `odsec_<48 hex>`. */
export function createOpenDeliveryWebhookSecret(): string {
  return `${OPEN_DELIVERY_WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString("hex")}`;
}

/** Erro do PostgREST indicando tabela/coluna ainda não migrada. */
export function isMissingOpenDeliverySchemaError(error: {
  message?: string | null;
} | null | undefined): boolean {
  const message = error?.message ?? "";
  return /does not exist|could not find|schema cache/i.test(message);
}

/** Configuração "vazia" (loja sem registro na tabela). */
export function emptyOpenDeliveryConfig(
  establishmentId: string
): OpenDeliveryConfig {
  return {
    establishmentId,
    enabled: false,
    protocolVersion: OPEN_DELIVERY_DEFAULT_PROTOCOL_VERSION,
    environment: OPEN_DELIVERY_DEFAULT_ENVIRONMENT,
    baseUrl: "",
    clientId: "",
    clientSecret: "",
    merchantId: "",
    webhookSecret: null,
    lastSyncAt: null,
    updatedAt: null,
    ready: false,
  };
}

/** Normaliza uma linha de `open_delivery_configs`. */
export function openDeliveryConfigFromRow(
  establishmentId: string,
  row: Record<string, unknown>
): OpenDeliveryConfig {
  const baseUrl = toOpenDeliveryText(row.base_url);
  const clientId = toOpenDeliveryText(row.client_id) ?? "";
  const clientSecret = toOpenDeliveryText(row.client_secret) ?? "";
  const merchantId = toOpenDeliveryText(row.merchant_id) ?? "";

  return {
    establishmentId,
    enabled: row.enabled === true,
    protocolVersion:
      normalizeOpenDeliveryProtocolVersion(row.protocol_version) ??
      OPEN_DELIVERY_DEFAULT_PROTOCOL_VERSION,
    environment:
      normalizeOpenDeliveryEnvironment(row.environment) ??
      OPEN_DELIVERY_DEFAULT_ENVIRONMENT,
    baseUrl: baseUrl ?? "",
    clientId,
    clientSecret,
    merchantId,
    webhookSecret: toOpenDeliveryText(row.webhook_secret),
    lastSyncAt: toOpenDeliveryText(row.last_sync_at),
    updatedAt: toOpenDeliveryText(row.updated_at),
    ready: Boolean(baseUrl && clientId && clientSecret && merchantId),
  };
}

/** Resultado da leitura da configuração. */
export type OpenDeliveryConfigLoad =
  | { status: "ok"; config: OpenDeliveryConfig }
  | { status: "missing" }
  | { status: "migration_required" }
  | { status: "error"; error: string };

/**
 * Carrega a configuração da loja.
 * `missing` = loja existe mas nunca configurou a integração (ou o registro foi
 * removido) — a tela mostra o formulário em branco.
 */
export async function loadOpenDeliveryConfig(
  admin: AdminClient,
  establishmentId: string
): Promise<OpenDeliveryConfigLoad> {
  const { data, error } = await admin
    .from(OPEN_DELIVERY_CONFIGS_TABLE)
    .select(CONFIG_COLUMNS)
    .eq("establishment_id", establishmentId)
    .maybeSingle();

  if (error) {
    if (isMissingOpenDeliverySchemaError(error)) {
      return { status: "migration_required" };
    }
    console.error("[open-delivery] falha ao carregar configuração", error.message);
    return { status: "error", error: "Não foi possível carregar a configuração." };
  }

  if (!data) return { status: "missing" };

  return {
    status: "ok",
    config: openDeliveryConfigFromRow(
      establishmentId,
      data as unknown as Record<string, unknown>
    ),
  };
}

/** Entrada aceita ao salvar (campos crus do corpo HTTP). */
export interface OpenDeliveryConfigSaveInput {
  enabled?: unknown;
  protocolVersion?: unknown;
  environment?: unknown;
  baseUrl?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  merchantId?: unknown;
  /** Gera um novo segredo de retorno (invalida o anterior no PDV). */
  regenerateSecret?: unknown;
}

/** Resultado da gravação. */
export type OpenDeliveryConfigSave =
  | { ok: true; config: OpenDeliveryConfig }
  | { ok: false; status: number; error: string; migrationRequired?: boolean };

/**
 * Valida + grava a configuração da loja (upsert por `establishment_id`).
 *
 * Regras:
 *  - `2.0` é recusada (estrutura pronta, contrato ainda não liberado);
 *  - para **ativar**, URL/Client ID/Client Secret/Merchant ID são obrigatórios —
 *    ligar a integração sem credenciais só geraria pedidos sem destino;
 *  - o segredo de retorno é gerado na primeira gravação e preservado depois
 *    (trocar exige `regenerateSecret` e atualizar o PDV).
 */
export async function saveOpenDeliveryConfig(
  admin: AdminClient,
  establishmentId: string,
  input: OpenDeliveryConfigSaveInput,
  current: OpenDeliveryConfig
): Promise<OpenDeliveryConfigSave> {
  const enabled =
    typeof input.enabled === "boolean" ? input.enabled : current.enabled;

  let protocolVersion: OpenDeliveryProtocolVersion = current.protocolVersion;
  if (input.protocolVersion !== undefined) {
    const normalized = normalizeOpenDeliveryProtocolVersion(
      input.protocolVersion
    );
    if (!normalized) {
      return {
        ok: false,
        status: 400,
        error: "Selecione uma versão de protocolo válida (1.4 ou 2.0).",
      };
    }
    if (!OPEN_DELIVERY_PROTOCOL_VERSION_META[normalized].available) {
      return {
        ok: false,
        status: 400,
        error:
          `A versão ${normalized} do Open Delivery ainda não envia pedidos. ` +
          "Use a versão 1.4.",
      };
    }
    protocolVersion = normalized;
  }

  let environment: OpenDeliveryEnvironment = current.environment;
  if (input.environment !== undefined) {
    const normalized = normalizeOpenDeliveryEnvironment(input.environment);
    if (!normalized) {
      return {
        ok: false,
        status: 400,
        error: "Selecione o ambiente do PDV (Sandbox ou Produção).",
      };
    }
    environment = normalized;
  }

  let baseUrl = current.baseUrl;
  if (input.baseUrl !== undefined) {
    const raw = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
    if (!raw) {
      baseUrl = "";
    } else {
      const validation = normalizeOpenDeliveryBaseUrl(raw);
      if (!validation.ok) {
        return { ok: false, status: 400, error: validation.error };
      }
      baseUrl = validation.url.replace(/\/+$/, "");
    }
  }

  const clientId =
    input.clientId !== undefined
      ? (toOpenDeliveryText(input.clientId) ?? "")
      : current.clientId;
  const merchantId =
    input.merchantId !== undefined
      ? (toOpenDeliveryText(input.merchantId) ?? "")
      : current.merchantId;
  const clientSecret =
    input.clientSecret !== undefined
      ? (toOpenDeliveryText(input.clientSecret) ?? "")
      : current.clientSecret;

  if (enabled) {
    if (!baseUrl) {
      return {
        ok: false,
        status: 400,
        error: "Informe a URL da API do PDV antes de ativar a integração.",
      };
    }
    if (!clientId || !clientSecret) {
      return {
        ok: false,
        status: 400,
        error:
          "Informe o Client ID e o Client Secret antes de ativar a integração.",
      };
    }
    if (!merchantId) {
      return {
        ok: false,
        status: 400,
        error:
          "Informe o Merchant ID (identificador da loja no PDV) antes de ativar a integração.",
      };
    }
  }

  const webhookSecret =
    input.regenerateSecret === true || !current.webhookSecret
      ? createOpenDeliveryWebhookSecret()
      : current.webhookSecret;

  const updatedAt = new Date().toISOString();

  const { data, error } = await admin
    .from(OPEN_DELIVERY_CONFIGS_TABLE)
    .upsert(
      {
        establishment_id: establishmentId,
        enabled,
        protocol_version: protocolVersion,
        environment,
        base_url: baseUrl || null,
        client_id: clientId || null,
        client_secret: clientSecret || null,
        merchant_id: merchantId || null,
        webhook_secret: webhookSecret,
        updated_at: updatedAt,
      },
      { onConflict: "establishment_id" }
    )
    .select(CONFIG_COLUMNS)
    .maybeSingle();

  if (error) {
    if (isMissingOpenDeliverySchemaError(error)) {
      return {
        ok: false,
        status: 400,
        error: `As tabelas da integração ainda não existem no banco. ${OPEN_DELIVERY_MIGRATION_HINT}`,
        migrationRequired: true,
      };
    }
    console.error("[open-delivery] falha ao salvar configuração", error.message);
    return {
      ok: false,
      status: 500,
      error: "Não foi possível salvar a configuração do Open Delivery.",
    };
  }

  const row = (data as Record<string, unknown> | null) ?? {
    establishment_id: establishmentId,
    enabled,
    protocol_version: protocolVersion,
    environment,
    base_url: baseUrl || null,
    client_id: clientId || null,
    client_secret: clientSecret || null,
    merchant_id: merchantId || null,
    webhook_secret: webhookSecret,
    last_sync_at: current.lastSyncAt,
    updated_at: updatedAt,
  };

  return { ok: true, config: openDeliveryConfigFromRow(establishmentId, row) };
}

/** Resultado da desconexão da integração. */
export type OpenDeliveryConfigDisconnect =
  | { ok: true; config: OpenDeliveryConfig }
  | { ok: false; status: number; error: string; migrationRequired?: boolean };

/** Registro local da desconexão em `open_delivery_events`. */
async function recordDisconnectEvent(
  admin: AdminClient,
  input: {
    establishmentId: string;
    protocolVersion: string;
    previousBaseUrl: string | null;
    previousMerchantId: string | null;
    disconnectedAt: string;
  }
): Promise<void> {
  const { error } = await admin.from(OPEN_DELIVERY_EVENTS_TABLE).insert({
    establishment_id: input.establishmentId,
    order_id: null,
    external_event_id: null,
    external_order_id: null,
    direction: "outbound",
    event_type: OPEN_DELIVERY_OUTBOUND_DISCONNECTED,
    protocol_version: input.protocolVersion,
    payload: {
      reason: "manual_disconnect",
      disconnected_at: input.disconnectedAt,
      previous_base_url: input.previousBaseUrl,
      previous_merchant_id: input.previousMerchantId,
    },
    status: "processed",
    error_message: null,
  });

  if (error && !isMissingOpenDeliverySchemaError(error)) {
    console.error("[open-delivery] falha ao registrar desconexão", error.message);
  }
}

/**
 * Desconecta a integração Open Delivery da loja.
 *
 * Limpa apenas o vínculo: `enabled = false`, `base_url`, `client_id`,
 * `client_secret`, `merchant_id` e `webhook_secret` viram `NULL` (as credenciais
 * e o segredo de retorno antigos deixam de valer imediatamente). `protocol_version`,
 * `environment`, `last_sync_at`, o histórico de `open_delivery_events` e os
 * pedidos da loja continuam intactos — a desconexão fica registrada no histórico
 * como `INTEGRATION_DISCONNECTED`.
 */
export async function disconnectOpenDeliveryConfig(
  admin: AdminClient,
  establishmentId: string
): Promise<OpenDeliveryConfigDisconnect> {
  const loaded = await loadOpenDeliveryConfig(admin, establishmentId);

  if (loaded.status === "migration_required") {
    return {
      ok: false,
      status: 400,
      error: `As tabelas da integração ainda não existem no banco. ${OPEN_DELIVERY_MIGRATION_HINT}`,
      migrationRequired: true,
    };
  }
  if (loaded.status === "error") {
    return { ok: false, status: 500, error: loaded.error };
  }
  if (loaded.status === "missing") {
    // Loja nunca configurou (ou já desconectou): nada a limpar nem a registrar.
    return { ok: true, config: emptyOpenDeliveryConfig(establishmentId) };
  }

  const current = loaded.config;
  const disconnectedAt = new Date().toISOString();

  const { data, error } = await admin
    .from(OPEN_DELIVERY_CONFIGS_TABLE)
    .update({
      enabled: false,
      base_url: null,
      client_id: null,
      client_secret: null,
      merchant_id: null,
      webhook_secret: null,
      updated_at: disconnectedAt,
    })
    .eq("establishment_id", establishmentId)
    .select(CONFIG_COLUMNS)
    .maybeSingle();

  if (error) {
    if (isMissingOpenDeliverySchemaError(error)) {
      return {
        ok: false,
        status: 400,
        error: `As tabelas da integração ainda não existem no banco. ${OPEN_DELIVERY_MIGRATION_HINT}`,
        migrationRequired: true,
      };
    }
    console.error("[open-delivery] falha ao desconectar", error.message);
    return {
      ok: false,
      status: 500,
      error: "Não foi possível desconectar a integração Open Delivery.",
    };
  }

  await recordDisconnectEvent(admin, {
    establishmentId,
    protocolVersion: current.protocolVersion,
    previousBaseUrl: current.baseUrl || null,
    previousMerchantId: current.merchantId || null,
    disconnectedAt,
  });

  const row = (data as Record<string, unknown> | null) ?? {
    establishment_id: establishmentId,
    enabled: false,
    protocol_version: current.protocolVersion,
    environment: current.environment,
    base_url: null,
    client_id: null,
    client_secret: null,
    merchant_id: null,
    webhook_secret: null,
    last_sync_at: current.lastSyncAt,
    updated_at: disconnectedAt,
  };

  return { ok: true, config: openDeliveryConfigFromRow(establishmentId, row) };
}
