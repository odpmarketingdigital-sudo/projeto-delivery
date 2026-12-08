/**
 * Adapter do contrato **Open Delivery 2.0** — estrutura pronta, despacho off.
 *
 * A camada versionada existe justamente para este momento: quando o PDV (ou o
 * mercado) publicar o contrato 2.0, basta implementar `buildOrderPayload` e
 * `dispatchOrder` aqui. Nada em `orders`, no checkout, no painel ou no
 * despachante muda — eles só conhecem a interface `OpenDeliveryAdapter`.
 *
 * Enquanto isso o adapter:
 *  - recusa o despacho com mensagem clara (a API/painel também bloqueiam salvar
 *    a loja em 2.0, para nenhum pedido se perder em silêncio);
 *  - reaproveita a leitura de eventos da 1.4 (o envelope de evento 2.0 preserva
 *    `id`/`eventType`/`orderId`/`orderExternalId`), o que permite homologar o
 *    webhook antes do envio de pedidos.
 */

import type { OpenDeliveryAdapter } from "../adapter";
import type {
  OpenDeliveryAuthResult,
  OpenDeliveryDispatchAttempt,
  OpenDeliveryInboundEvent,
} from "../types";
import { OPEN_DELIVERY_TOKEN_PATH } from "../v1_4/auth";
import { fromOpenDeliveryEventV14 } from "../v1_4/mapper";

/** Mensagem exibida no painel/API enquanto a 2.0 não é liberada. */
export const OPEN_DELIVERY_V20_UNAVAILABLE_REASON =
  "A versão 2.0 do Open Delivery ainda não está disponível para envio de pedidos. Selecione a versão 1.4.";

/** Cria o adapter da versão 2.0 (sem despacho por enquanto). */
export function createOpenDeliveryV20Adapter(): OpenDeliveryAdapter {
  return {
    version: "2.0",
    available: false,
    unavailableReason: OPEN_DELIVERY_V20_UNAVAILABLE_REASON,
    tokenPath: OPEN_DELIVERY_TOKEN_PATH,
    ordersPath: null,

    buildOrderPayload() {
      return null;
    },

    serializeOrderPayload() {
      return null;
    },

    parseInboundEvent(payload: unknown): OpenDeliveryInboundEvent | null {
      return fromOpenDeliveryEventV14(payload);
    },

    async authenticate(): Promise<OpenDeliveryAuthResult> {
      return {
        ok: false,
        error: OPEN_DELIVERY_V20_UNAVAILABLE_REASON,
        httpStatus: null,
        durationMs: 0,
      };
    },

    async dispatchOrder(): Promise<OpenDeliveryDispatchAttempt> {
      return {
        ok: false,
        httpStatus: null,
        error: OPEN_DELIVERY_V20_UNAVAILABLE_REASON,
        durationMs: 0,
        externalOrderId: null,
        responseBody: null,
      };
    },
  };
}
