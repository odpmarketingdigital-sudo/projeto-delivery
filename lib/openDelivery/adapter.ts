/**
 * Interface de adapter do protocolo Open Delivery + factory por versão.
 *
 * A ideia é simples: **um adapter por versão de contrato**. Todo o resto da
 * plataforma (rotas, despachante, painel) fala só com esta interface, então
 * subir da 1.4 para a 2.0 é adicionar `v2_0/adapter.ts` — nada de `if (versao)`
 * espalhado pelo código.
 *
 * Os adapters fazem I/O (OAuth2 + POST do pedido) e por isso são **server-only**
 * (importados apenas por `lib/openDelivery/dispatcher.ts` e pelas rotas).
 */

import {
  OPEN_DELIVERY_ACTIVE_PROTOCOL_VERSION,
  normalizeOpenDeliveryProtocolVersion,
  type OpenDeliveryAuthResult,
  type OpenDeliveryConfig,
  type OpenDeliveryCredentials,
  type OpenDeliveryDispatchAttempt,
  type OpenDeliveryInboundEvent,
  type OpenDeliveryOrderPayload,
  type OpenDeliveryOrderSource,
  type OpenDeliveryProtocolVersion,
} from "./types";
import { createOpenDeliveryV14Adapter } from "./v1_4/adapter";
import { createOpenDeliveryV20Adapter } from "./v2_0/adapter";

/** Entrada do mapper de saída (pedido do banco → modelo interno). */
export interface OpenDeliveryOrderPayloadInput {
  order: OpenDeliveryOrderSource;
  merchantId: string;
}

/** Opções de autenticação. */
export interface OpenDeliveryAuthOptions {
  /** Ignora o cache e pede um token novo (botão “Testar conexão”). */
  forceRefresh?: boolean;
  timeoutMs?: number;
}

/** Opções de envio do pedido. */
export interface OpenDeliveryDispatchOptions {
  /** Token já obtido (evita uma autenticação extra antes do POST). */
  accessToken?: string;
  timeoutMs?: number;
}

/**
 * Contrato comum a todas as versões do protocolo.
 *
 * `buildOrderPayload`/`parseInboundEvent` são puros (fáceis de testar) e
 * `authenticate`/`dispatchOrder` fazem a parte de rede.
 */
export interface OpenDeliveryAdapter {
  readonly version: OpenDeliveryProtocolVersion;
  /** `false` enquanto a versão não tem despacho implementado. */
  readonly available: boolean;
  /** Explicação exibida no painel/API quando `available === false`. */
  readonly unavailableReason: string | null;
  /** Caminho do endpoint OAuth2, relativo à URL base do PDV. */
  readonly tokenPath: string;
  /** Caminho do endpoint de pedidos (ou `null` quando indisponível). */
  readonly ordersPath: string | null;
  /** Converte o pedido do iPepper no payload desta versão (ou `null`). */
  buildOrderPayload(
    input: OpenDeliveryOrderPayloadInput
  ): OpenDeliveryOrderPayload | null;
  /** JSON exato enviado ao PDV (guardado no histórico para auditoria). */
  serializeOrderPayload(
    payload: OpenDeliveryOrderPayload
  ): Record<string, unknown> | null;
  /** Traduz um corpo de webhook do PDV em evento normalizado. */
  parseInboundEvent(payload: unknown): OpenDeliveryInboundEvent | null;
  /** OAuth2 `client_credentials` com cache e renovação automática. */
  authenticate(
    credentials: OpenDeliveryCredentials | OpenDeliveryConfig,
    options?: OpenDeliveryAuthOptions
  ): Promise<OpenDeliveryAuthResult>;
  /** Envia o pedido ao PDV (renova o token e repete uma vez em caso de 401). */
  dispatchOrder(
    credentials: OpenDeliveryCredentials | OpenDeliveryConfig,
    payload: OpenDeliveryOrderPayload,
    options?: OpenDeliveryDispatchOptions
  ): Promise<OpenDeliveryDispatchAttempt>;
}

/**
 * Devolve o adapter da versão informada.
 *
 * Valores desconhecidos (base antiga, payload adulterado) caem na versão ativa
 * em vez de lançar — a integração nunca deve derrubar o checkout.
 */
export function getOpenDeliveryAdapter(
  version: unknown
): OpenDeliveryAdapter {
  const normalized =
    normalizeOpenDeliveryProtocolVersion(version) ??
    OPEN_DELIVERY_ACTIVE_PROTOCOL_VERSION;

  switch (normalized) {
    case "1.4":
      return createOpenDeliveryV14Adapter();
    case "2.0":
      return createOpenDeliveryV20Adapter();
    default:
      return createOpenDeliveryV14Adapter();
  }
}
