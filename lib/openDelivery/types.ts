/**
 * Tipos e normalizadores do protocolo **Open Delivery** (camada isomórfica).
 *
 * Este módulo é importado pelo painel (client), pelas rotas de API e pelo
 * despachante (server). Portanto NÃO importa nada exclusivo de Node: assinatura
 * HMAC (`node:crypto`) e envio HTTP ficam em `lib/openDelivery/http.ts`,
 * `lib/openDelivery/signature.ts` e nos adapters de versão.
 *
 * ## Arquitetura versionada
 *
 * O protocolo Open Delivery evolui por versões de contrato (1.0 → 1.4 → 2.0).
 * Toda a plataforma conversa com um **modelo interno normalizado** definido
 * aqui; cada versão do protocolo tem seu adapter (`lib/openDelivery/v1_4`,
 * `lib/openDelivery/v2_0`) que traduz esse modelo para o JSON daquela versão e
 * de volta. Assim, subir para a 2.0 é adicionar um adapter — sem tocar em
 * `orders`, no checkout ou no painel.
 *
 * ## Cenário desta entrega
 *
 * O iPepper atua como **Cardápio Virtual / Canal de Vendas (Ordering
 * Application)**: monta o pedido e o envia ao **PDV externo** que o restaurante
 * já usa (que atua como Hub), autenticando por OAuth2 `client_credentials`. O
 * PDV devolve as mudanças de status por webhook, que o iPepper traduz para o
 * seu próprio fluxo (`pendente → preparando → entrega → finalizado`).
 */

import type { OrderStatus } from "@/lib/types";
import type { ProductUnit } from "@/lib/units";
import { normalizeWebhookUrl } from "@/lib/integrations/webhookEvents";

// ---------------------------------------------------------------------------
// Versões e ambientes
// ---------------------------------------------------------------------------

/** Versões de protocolo conhecidas pela plataforma (ordem do seletor do painel). */
export const OPEN_DELIVERY_PROTOCOL_VERSIONS = ["1.4", "2.0"] as const;

export type OpenDeliveryProtocolVersion =
  (typeof OPEN_DELIVERY_PROTOCOL_VERSIONS)[number];

/** Versão gravada quando a loja ainda não escolheu nenhuma. */
export const OPEN_DELIVERY_DEFAULT_PROTOCOL_VERSION: OpenDeliveryProtocolVersion =
  "1.4";

/**
 * Versão com despacho habilitado hoje.
 *
 * A 2.0 já tem a estrutura pronta (`lib/openDelivery/v2_0/adapter.ts`), mas o
 * contrato dela ainda não é atendido pelos PDVs do mercado: salvar a loja com
 * `2.0` é recusado pela API para evitar pedidos que nunca chegariam ao PDV.
 */
export const OPEN_DELIVERY_ACTIVE_PROTOCOL_VERSION: OpenDeliveryProtocolVersion =
  "1.4";

/** Ambientes do PDV (`sandbox` para homologação). */
export const OPEN_DELIVERY_ENVIRONMENTS = ["sandbox", "production"] as const;

export type OpenDeliveryEnvironment = (typeof OPEN_DELIVERY_ENVIRONMENTS)[number];

export const OPEN_DELIVERY_DEFAULT_ENVIRONMENT: OpenDeliveryEnvironment =
  "sandbox";

/** Rótulos usados no seletor do painel. */
export const OPEN_DELIVERY_PROTOCOL_VERSION_META: Record<
  OpenDeliveryProtocolVersion,
  { label: string; description: string; available: boolean }
> = {
  "1.4": {
    label: "1.4",
    description:
      "Versão estável do padrão Open Delivery, aceita pelos PDVs do mercado.",
    available: true,
  },
  "2.0": {
    label: "2.0 (em breve)",
    description:
      "Estrutura já preparada na plataforma; será liberada quando os PDVs publicarem o contrato 2.0.",
    available: false,
  },
};

export const OPEN_DELIVERY_ENVIRONMENT_META: Record<
  OpenDeliveryEnvironment,
  { label: string; description: string }
> = {
  sandbox: {
    label: "Sandbox",
    description: "Ambiente de homologação fornecido pelo PDV.",
  },
  production: {
    label: "Produção",
    description: "Ambiente real: os pedidos da loja passam a valer no PDV.",
  },
};

/** Normaliza a versão do protocolo (`"1.4"`, `1.4`, `v1.4`…). */
export function normalizeOpenDeliveryProtocolVersion(
  value: unknown
): OpenDeliveryProtocolVersion | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const text = value.toFixed(1);
    return (OPEN_DELIVERY_PROTOCOL_VERSIONS as readonly string[]).includes(text)
      ? (text as OpenDeliveryProtocolVersion)
      : null;
  }
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/^v/i, "").replace(/,/g, ".");
  return (OPEN_DELIVERY_PROTOCOL_VERSIONS as readonly string[]).includes(
    normalized
  )
    ? (normalized as OpenDeliveryProtocolVersion)
    : null;
}

/** Normaliza o ambiente do PDV (aceita `prod`, `homolog`, `test`…). */
export function normalizeOpenDeliveryEnvironment(
  value: unknown
): OpenDeliveryEnvironment | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "sandbox" ||
    normalized === "homolog" ||
    normalized === "homologacao" ||
    normalized === "test" ||
    normalized === "testing"
  ) {
    return "sandbox";
  }
  if (
    normalized === "production" ||
    normalized === "prod" ||
    normalized === "producao"
  ) {
    return "production";
  }
  return null;
}

// ---------------------------------------------------------------------------
// URL do PDV
// ---------------------------------------------------------------------------

/** Resultado da validação da URL base do PDV. */
export type OpenDeliveryUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Valida/normaliza a URL base da API do PDV.
 *
 * Reaproveita `normalizeWebhookUrl` (HTTPS obrigatório, sem credenciais
 * embutidas e bloqueio de alvos internos/privados — proteção de SSRF), apenas
 * com as mensagens no vocabulário desta integração.
 */
export function normalizeOpenDeliveryBaseUrl(
  value: unknown
): OpenDeliveryUrlValidation {
  const validation = normalizeWebhookUrl(value);
  if (!validation.ok) {
    const error = validation.error
      .replace(
        "Informe a URL de destino do webhook.",
        "Informe a URL da API do PDV (ex.: https://pdv.sualoja.com.br/open-delivery)."
      )
      .replace(
        "Exemplo: https://parceiro.com/webhooks/ipepper",
        "Exemplo: https://pdv.sualoja.com.br/open-delivery"
      );
    return { ok: false, error };
  }
  return { ok: true, url: validation.url };
}

/**
 * Junta a URL base do PDV com um caminho do protocolo, sem barras duplicadas.
 * `buildOpenDeliveryUrl("https://pdv.com/api/", "/orders")` → `https://pdv.com/api/orders`.
 */
export function buildOpenDeliveryUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  const suffix = path.trim().replace(/^\/+/, "");
  return suffix ? `${base}/${suffix}` : base;
}

// ---------------------------------------------------------------------------
// Configuração / credenciais do PDV
// ---------------------------------------------------------------------------

/** Credenciais OAuth2 + identificador do lojista no PDV. */
export interface OpenDeliveryCredentials {
  /** URL base da API do PDV (sempre HTTPS, normalizada). */
  baseUrl: string;
  /** `client_id` OAuth2 fornecido pelo PDV. */
  clientId: string;
  /** `client_secret` OAuth2 fornecido pelo PDV. */
  clientSecret: string;
  /** Identificador da loja/merchant no PDV (vai no payload do pedido). */
  merchantId: string;
}

/** Configuração completa da integração de uma loja (linha normalizada). */
export interface OpenDeliveryConfig extends OpenDeliveryCredentials {
  establishmentId: string;
  enabled: boolean;
  protocolVersion: OpenDeliveryProtocolVersion;
  environment: OpenDeliveryEnvironment;
  /** Segredo usado para validar o webhook de retorno do PDV. */
  webhookSecret: string | null;
  /** Momento do último pedido aceito pelo PDV. */
  lastSyncAt: string | null;
  updatedAt: string | null;
  /** `true` quando todas as credenciais obrigatórias estão preenchidas. */
  ready: boolean;
}

/** Texto limpo ou `null` (nunca string vazia). */
export function toOpenDeliveryText(value: unknown): string | null {
  if (typeof value !== "string") {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Número finito ou `null`. */
export function toOpenDeliveryNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(",", "."));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Dinheiro em reais com 2 casas (ausente/inválido = 0). */
export function toOpenDeliveryMoney(value: unknown): number {
  const parsed = toOpenDeliveryNumber(value);
  if (parsed === null) return 0;
  return Math.round(parsed * 100) / 100;
}

/** Somente dígitos (telefone, documento). */
export function onlyDigits(value: unknown): string {
  if (typeof value !== "string") {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
  }
  return value.replace(/\D/g, "");
}

// ---------------------------------------------------------------------------
// Pedido de origem (linha de `public.orders`)
// ---------------------------------------------------------------------------

/**
 * Linha de `public.orders` usada para montar o payload.
 *
 * Os campos são `unknown` de propósito: `items`/`customer_address` são jsonb e
 * colunas novas (ex.: `card_type`) podem não existir em bases legadas — o mapper
 * normaliza tudo com tolerância.
 */
export interface OpenDeliveryOrderSource {
  id?: unknown;
  establishment_id?: unknown;
  status?: unknown;
  delivery_type?: unknown;
  service_channel?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  customer_name?: unknown;
  customer_phone?: unknown;
  customer_document?: unknown;
  customer_address?: unknown;
  items?: unknown;
  subtotal?: unknown;
  delivery_fee?: unknown;
  discount_amount?: unknown;
  total?: unknown;
  payment_method?: unknown;
  payment_status?: unknown;
  card_type?: unknown;
  card_brand?: unknown;
  meal_voucher?: unknown;
  change_for?: unknown;
  notes?: unknown;
  coupon_code?: unknown;
  estimated_delivery_time?: unknown;
  estimated_delivery_at?: unknown;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001): o valor
   * já vem somado em `total` (→ `orderAmount`); as flags dizem o que o
   * entregador precisa devolver à loja e viram texto em `observations`.
   */
  return_fee_amount?: unknown;
  requires_pos_terminal?: unknown;
  requires_cash_return?: unknown;
  cash_return_reason?: unknown;
}

// ---------------------------------------------------------------------------
// Payload normalizado (modelo interno → cada adapter serializa no seu formato)
// ---------------------------------------------------------------------------

/** Modalidade do pedido no padrão Open Delivery. */
export type OpenDeliveryOrderType = "DELIVERY" | "TAKEOUT" | "INDOOR";

/** Métodos de pagamento aceitos pelo padrão. */
export type OpenDeliveryPaymentMethod =
  | "CASH"
  | "CREDIT"
  | "DEBIT"
  | "PIX"
  | "MEAL_VOUCHER"
  | "FOOD_VOUCHER"
  | "OTHER";

export interface OpenDeliveryPhone {
  /** DDI sem `+` (ex.: `55`). */
  countryCode: string | null;
  /** DDD (ex.: `11`). */
  areaCode: string | null;
  /** Número sem DDI/DDD. */
  number: string;
}

export interface OpenDeliveryCustomer {
  id: string | null;
  name: string;
  phone: OpenDeliveryPhone | null;
  documentNumber: string | null;
}

export interface OpenDeliveryAddress {
  country: string;
  state: string | null;
  city: string | null;
  district: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  reference: string | null;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** Opção do item: adicional (`ADDON`) ou sabor do meio a meio (`FLAVOR`). */
export interface OpenDeliveryItemOption {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  type: "ADDON" | "FLAVOR";
  observations: string | null;
}

export interface OpenDeliveryItem {
  /** `product_id` do cardápio (ou `item-<n>` quando ausente). */
  id: string;
  name: string;
  externalCode: string | null;
  /**
   * Quantidade: inteira em `un`, decimal (até 3 casas) em `kg`/`g`/`l`/`ml`.
   * `unitPrice`/`totalPrice` são sempre POR unidade de medida (`unitType`).
   */
  quantity: number;
  /**
   * Unidade de medida do item (`un` no padrão e nos pedidos anteriores à
   * migração). O contrato Open Delivery 1.4 não tem campo de unidade: o peso
   * viaja como `quantity` decimal, então o PDV lê `1.5` como 1,5 kg.
   */
  unitType: ProductUnit;
  /** Preço unitário do produto (sem adicionais). */
  unitPrice: number;
  /** Preço total da linha (produto + adicionais, x quantidade). */
  totalPrice: number;
  observations: string | null;
  options: OpenDeliveryItemOption[];
}

export interface OpenDeliveryFee {
  type: "DELIVERY_FEE";
  price: number;
}

export interface OpenDeliveryDiscount {
  type: "COUPON";
  amount: number;
}

export interface OpenDeliveryPayment {
  method: OpenDeliveryPaymentMethod;
  currency: "BRL";
  /** Pagamento presencial (maquininha/dinheiro) ou online (gateway). */
  type: "OFFLINE" | "ONLINE";
  value: number;
  /** Troco informado (somente dinheiro). */
  changeFor: number | null;
}

/**
 * Pedido no **modelo interno** do iPepper.
 *
 * Cada adapter converte este objeto para o JSON da sua versão do protocolo
 * (`v1_4/mapper.ts` → contrato 1.4). Manter as duas pontas separadas evita que
 * a mudança de versão respingue no banco ou no checkout.
 */
export interface OpenDeliveryOrderPayload {
  /** Id do pedido no iPepper (UUID). */
  id: string;
  /** Código curto exibido ao operador do PDV (ex.: `#A1B2C3`). */
  displayId: string;
  merchantId: string;
  type: OpenDeliveryOrderType;
  createdAt: string;
  orderTiming: "IMMEDIATE" | "SCHEDULED";
  customer: OpenDeliveryCustomer;
  items: OpenDeliveryItem[];
  otherFees: OpenDeliveryFee[];
  discounts: OpenDeliveryDiscount[];
  /** Endereço de entrega (`null` em retirada). */
  deliveryAddress: OpenDeliveryAddress | null;
  /** Janela prevista de entrega (ISO) quando a loja informa uma previsão. */
  estimatedDeliveryAt: string | null;
  observations: string | null;
  totals: {
    itemsPrice: number;
    otherFees: number;
    discount: number;
    orderAmount: number;
  };
  payments: {
    prepaid: number;
    pending: number;
    methods: OpenDeliveryPayment[];
  };
}

// ---------------------------------------------------------------------------
// Eventos de retorno (PDV → iPepper)
// ---------------------------------------------------------------------------

/** Eventos de status que o iPepper entende vindos do PDV. */
export const OPEN_DELIVERY_INBOUND_EVENTS = [
  "CONFIRMED",
  "PREPARATION_STARTED",
  "READY_FOR_PICKUP",
  "DISPATCHED",
  "CONCLUDED",
  "CANCELLED",
] as const;

export type OpenDeliveryInboundEventType =
  (typeof OPEN_DELIVERY_INBOUND_EVENTS)[number];

/**
 * Status interno equivalente a cada evento do PDV.
 *
 * O PDV é a fonte da verdade operacional depois que o pedido chega lá: o
 * operador dele confirma, inicia o preparo, despacha e conclui. O iPepper
 * espelha esses marcos no seu próprio Kanban.
 */
export const OPEN_DELIVERY_EVENT_STATUS: Record<
  OpenDeliveryInboundEventType,
  OrderStatus
> = {
  CONFIRMED: "preparando",
  PREPARATION_STARTED: "preparando",
  READY_FOR_PICKUP: "entrega",
  DISPATCHED: "entrega",
  CONCLUDED: "finalizado",
  CANCELLED: "cancelado",
};

/** Rótulos exibidos no histórico de eventos e nos logs. */
export const OPEN_DELIVERY_EVENT_META: Record<
  OpenDeliveryInboundEventType,
  { label: string; description: string }
> = {
  CONFIRMED: {
    label: "Pedido confirmado",
    description: "O PDV confirmou o pedido (entra em preparo).",
  },
  PREPARATION_STARTED: {
    label: "Preparo iniciado",
    description: "A cozinha do PDV começou a preparar o pedido.",
  },
  READY_FOR_PICKUP: {
    label: "Pronto",
    description: "Pedido pronto no PDV, aguardando entrega ou retirada.",
  },
  DISPATCHED: {
    label: "Saiu para entrega",
    description: "O entregador do PDV saiu com o pedido.",
  },
  CONCLUDED: {
    label: "Pedido concluído",
    description: "O PDV concluiu o pedido (entregue ou retirado).",
  },
  CANCELLED: {
    label: "Pedido cancelado",
    description: "O PDV cancelou o pedido.",
  },
};

/**
 * Aliases aceitos na borda.
 *
 * Cada PDV nomeia os eventos de um jeito; normalizamos as variações conhecidas
 * (inclusive em português) para reduzir suporte manual na hora de conectar uma
 * loja nova.
 */
const OPEN_DELIVERY_EVENT_ALIASES: Record<
  string,
  OpenDeliveryInboundEventType
> = {
  CONFIRMED: "CONFIRMED",
  ORDER_CONFIRMED: "CONFIRMED",
  ACCEPTED: "CONFIRMED",
  ORDER_ACCEPTED: "CONFIRMED",
  PREPARATION_STARTED: "PREPARATION_STARTED",
  PREPARING: "PREPARATION_STARTED",
  IN_PREPARATION: "PREPARATION_STARTED",
  READY: "READY_FOR_PICKUP",
  READY_FOR_PICKUP: "READY_FOR_PICKUP",
  READY_TO_PICKUP: "READY_FOR_PICKUP",
  READY_FOR_DELIVERY: "READY_FOR_PICKUP",
  DISPATCHED: "DISPATCHED",
  SHIPPED: "DISPATCHED",
  OUT_FOR_DELIVERY: "DISPATCHED",
  CONCLUDED: "CONCLUDED",
  COMPLETED: "CONCLUDED",
  DELIVERED: "CONCLUDED",
  FINISHED: "CONCLUDED",
  CANCELLED: "CANCELLED",
  CANCELED: "CANCELLED",
  ORDER_CANCELLED: "CANCELLED",
  REJECTED: "CANCELLED",
};

/** Normaliza o `eventType` recebido do PDV (aceita snake_case/minúsculas). */
export function normalizeOpenDeliveryInboundEventType(
  value: unknown
): OpenDeliveryInboundEventType | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .replace(/[\s-]+/g, "_")
    .toUpperCase();
  return OPEN_DELIVERY_EVENT_ALIASES[normalized] ?? null;
}

/** Evento de retorno já normalizado. */
export interface OpenDeliveryInboundEvent {
  /** Id do evento no PDV (chave de idempotência). `null` quando ausente. */
  eventId: string | null;
  eventType: OpenDeliveryInboundEventType;
  /** Valor original enviado pelo PDV (auditoria). */
  rawEventType: string;
  /** Id do pedido no PDV (hub). */
  externalOrderId: string | null;
  /** Id do pedido no iPepper, quando o PDV devolve o nosso id. */
  orderId: string | null;
  occurredAt: string | null;
  /** Status interno equivalente. */
  status: OrderStatus;
}

// ---------------------------------------------------------------------------
// Histórico (`public.open_delivery_events`)
// ---------------------------------------------------------------------------

/** Evento enviado pelo iPepper ao PDV. */
export const OPEN_DELIVERY_OUTBOUND_CREATED = "ORDER_CREATED";
/** Evento local do botão “Testar conexão” (não vai ao PDV). */
export const OPEN_DELIVERY_OUTBOUND_TEST = "CONNECTION_TEST";
/**
 * Evento local da desconexão manual da integração
 * (`DELETE /api/open-delivery/config`): registra a auditoria no histórico, sem
 * enviar nada ao PDV.
 */
export const OPEN_DELIVERY_OUTBOUND_DISCONNECTED = "INTEGRATION_DISCONNECTED";

export type OpenDeliveryEventDirection = "outbound" | "inbound";
export type OpenDeliveryEventStatus = "processed" | "failed";

/** Linha do histórico de eventos (enviados e recebidos). */
export interface OpenDeliveryEventRow {
  id: string;
  establishment_id: string;
  order_id: string | null;
  external_event_id: string | null;
  external_order_id: string | null;
  direction: OpenDeliveryEventDirection;
  event_type: string;
  protocol_version: string;
  status: OpenDeliveryEventStatus;
  error_message: string | null;
  created_at: string | null;
}

// ---------------------------------------------------------------------------
// Resultados de autenticação / despacho
// ---------------------------------------------------------------------------

/** Resultado da autenticação OAuth2 (`client_credentials`). */
export type OpenDeliveryAuthResult =
  | {
      ok: true;
      accessToken: string;
      /** Epoch (ms) de expiração; `null` quando o PDV não informa. */
      expiresAt: number | null;
      /** `true` quando reaproveitou o token em cache. */
      cached: boolean;
      durationMs: number;
    }
  | {
      ok: false;
      error: string;
      httpStatus: number | null;
      durationMs: number;
    };

/** Resultado de uma tentativa de envio do pedido ao PDV. */
export interface OpenDeliveryDispatchAttempt {
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  durationMs: number;
  /** Id do pedido no PDV, devolvido na resposta (quando houver). */
  externalOrderId: string | null;
  /** Corpo da resposta (truncado) para auditoria. */
  responseBody: string | null;
}
