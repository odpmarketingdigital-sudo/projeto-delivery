/**
 * Adapter do contrato **Open Delivery 1.4** (server-only).
 *
 * Implementa o `OpenDeliveryAdapter`:
 *  - `buildOrderPayload` → `v1_4/mapper.ts` (modelo interno);
 *  - `parseInboundEvent` → tradução dos eventos do PDV para o status interno;
 *  - `authenticate` → OAuth2 `client_credentials` com cache (renovação automática);
 *  - `dispatchOrder` → `POST {baseUrl}/orders` com `Authorization: Bearer`,
 *    repetindo **uma vez** com token novo se o PDV responder `401`.
 */

import type {
  OpenDeliveryAdapter,
  OpenDeliveryAuthOptions,
  OpenDeliveryDispatchOptions,
  OpenDeliveryOrderPayloadInput,
} from "../adapter";
import {
  openDeliveryErrorMessage,
  openDeliveryFieldText,
  requestOpenDelivery,
} from "../http";
import {
  buildOpenDeliveryUrl,
  type OpenDeliveryAuthResult,
  type OpenDeliveryCredentials,
  type OpenDeliveryDispatchAttempt,
  type OpenDeliveryInboundEvent,
  type OpenDeliveryOrderPayload,
} from "../types";
import {
  OPEN_DELIVERY_TOKEN_PATH,
  OPEN_DELIVERY_USER_AGENT,
  getOpenDeliveryAccessToken,
} from "./auth";
import {
  fromOpenDeliveryEventV14,
  toOpenDeliveryOrderV14,
  toOpenDeliveryV14Json,
} from "./mapper";

/** Endpoint que recebe pedidos no protocolo 1.4. */
export const OPEN_DELIVERY_ORDERS_PATH_V14 = "/orders";

/** Recorte do corpo de resposta salvo em `open_delivery_events`. */
const RESPONSE_LOG_LIMIT = 2_000;

function buildAttemptError(
  message: string,
  durationMs: number,
  httpStatus: number | null = null
): OpenDeliveryDispatchAttempt {
  return {
    ok: false,
    httpStatus,
    error: message,
    durationMs,
    externalOrderId: null,
    responseBody: null,
  };
}

/** Cria o adapter da versão 1.4 (uma instância por chamada; sem estado). */
export function createOpenDeliveryV14Adapter(): OpenDeliveryAdapter {
  return {
    version: "1.4",
    available: true,
    unavailableReason: null,
    tokenPath: OPEN_DELIVERY_TOKEN_PATH,
    ordersPath: OPEN_DELIVERY_ORDERS_PATH_V14,

    buildOrderPayload(input: OpenDeliveryOrderPayloadInput) {
      return toOpenDeliveryOrderV14(input);
    },

    serializeOrderPayload(payload: OpenDeliveryOrderPayload) {
      return Object.fromEntries(Object.entries(toOpenDeliveryV14Json(payload)));
    },

    parseInboundEvent(payload: unknown): OpenDeliveryInboundEvent | null {
      return fromOpenDeliveryEventV14(payload);
    },

    authenticate(
      credentials: OpenDeliveryCredentials,
      options?: OpenDeliveryAuthOptions
    ): Promise<OpenDeliveryAuthResult> {
      return getOpenDeliveryAccessToken(credentials, options);
    },

    async dispatchOrder(
      credentials: OpenDeliveryCredentials,
      payload: OpenDeliveryOrderPayload,
      options?: OpenDeliveryDispatchOptions
    ): Promise<OpenDeliveryDispatchAttempt> {
      const startedAt = Date.now();
      const url = buildOpenDeliveryUrl(credentials.baseUrl, OPEN_DELIVERY_ORDERS_PATH_V14);
      const body = JSON.stringify(toOpenDeliveryV14Json(payload));

      const send = (accessToken: string) =>
        requestOpenDelivery({
          url,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${accessToken}`,
            "User-Agent": OPEN_DELIVERY_USER_AGENT,
          },
          body,
          timeoutMs: options?.timeoutMs,
        });

      let accessToken = options?.accessToken ?? null;
      if (!accessToken) {
        const auth = await getOpenDeliveryAccessToken(credentials, {
          timeoutMs: options?.timeoutMs,
        });
        if (!auth.ok) {
          return buildAttemptError(auth.error, Date.now() - startedAt, auth.httpStatus);
        }
        accessToken = auth.accessToken;
      }

      let response = await send(accessToken);

      // Token expirado/rotacionado no PDV: renova e repete UMA vez.
      if (response.status === 401) {
        const refreshed = await getOpenDeliveryAccessToken(credentials, {
          forceRefresh: true,
          timeoutMs: options?.timeoutMs,
        });
        if (refreshed.ok) {
          response = await send(refreshed.accessToken);
        }
      }

      const durationMs = Date.now() - startedAt;
      const externalOrderId =
        openDeliveryFieldText(response.json?.id) ??
        openDeliveryFieldText(response.json?.orderId) ??
        openDeliveryFieldText(response.json?.order_id);
      const responseBody = response.text
        ? response.text.slice(0, RESPONSE_LOG_LIMIT)
        : null;

      if (!response.ok) {
        return {
          ok: false,
          httpStatus: response.status,
          error: response.error
            ? response.error
            : openDeliveryErrorMessage(
                response.json,
                `O PDV recusou o pedido (HTTP ${response.status ?? "?"}).`
              ),
          durationMs,
          externalOrderId,
          responseBody,
        };
      }

      return {
        ok: true,
        httpStatus: response.status,
        error: null,
        durationMs,
        externalOrderId,
        responseBody,
      };
    },
  };
}
