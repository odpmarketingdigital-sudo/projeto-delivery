/**
 * Notificações automáticas de pedidos pelo WhatsApp (Evolution API).
 *
 * Dois eventos do ciclo do pedido são comunicados sem intervenção humana:
 *
 * 1. **Novo pedido** (`POST /api/orders`) — a loja recebe o resumo completo do
 *    pedido (itens com observações, total, forma de pagamento e endereço ou
 *    retirada) no WhatsApp/telefone cadastrado em `establishments`;
 * 2. **Mudança de status** (`PUT /api/orders`) — o cliente recebe uma mensagem
 *    amigável no número informado no checkout (`orders.customer_phone`), com
 *    textos por etapa (`pendente`, `preparando`, `entrega`, `finalizado`,
 *    `cancelado`).
 *
 * Regras importantes:
 * - Quem envia é SEMPRE a instância da própria loja
 *   (`establishments.whatsapp_instance_name`), porque a Evolution API só entrega
 *   mensagens de um número conectado. Loja sem instância = nada é enviado.
 * - Telefones passam por `normalizeWhatsAppMobileNumber` (`lib/whatsappPhone.ts`):
 *   máscara fora, DDI 55 + DDD válidos e nono dígito no celular. Fixo, número
 *   incompleto ou pedido sem `customer_phone` é IGNORADO com log — a Evolution
 *   responderia `400 Bad Request` para esses casos.
 * - A notificação NUNCA quebra o fluxo do pedido: as rotas chamam estas funções
 *   dentro de `try/catch` e só registram o resultado no log do servidor.
 * - Se a loja conectou no WhatsApp o mesmo número que recebe as notificações, a
 *   mensagem cai na conversa "Você" — comportamento do próprio WhatsApp, não um
 *   erro do sistema.
 *
 * Módulo **exclusivo do servidor** (usa `EVOLUTION_API_KEY`, nunca vai ao
 * navegador).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeOrderStatus } from "@/lib/types";
import { normalizeProductUnit, normalizeQuantity } from "@/lib/units";
import { loyaltyPointsLabel, type LoyaltyRewardMode } from "@/lib/loyalty";
import { orderDeliveryType } from "@/lib/orderStatus";
import { normalizeWhatsappInstanceName } from "@/lib/whatsappAssistant";
import {
  isWhatsAppMobileNumber,
  normalizeWhatsAppMobileNumber,
} from "@/lib/whatsappPhone";
import {
  buildOrderWhatsAppMessage,
  orderShortCode,
  resolveStoreWhatsAppNumber,
  type WhatsAppOrderAddress,
  type WhatsAppOrderItem,
} from "@/lib/whatsappOrder";
import { sendWhatsappText } from "@/lib/whatsapp/evolution";

/**
 * Tempo máximo de UMA notificação.
 *
 * Mais curto que o padrão de `requestEvolution` (12 s) de propósito: o envio
 * acontece dentro da requisição do pedido e a Evolution fora do ar não pode
 * atrasar o checkout do cliente.
 */
export const ORDER_NOTIFICATION_TIMEOUT_MS = 6_000;

/** Colunas de `public.establishments` usadas no envio. */
export interface OrderNotificationStore {
  name?: string | null;
  /** Número divulgado pela loja (tem prioridade sobre `phone`). */
  whatsapp?: string | null;
  phone?: string | null;
  /** Instância da Evolution API vinculada à loja. */
  whatsapp_instance_name?: string | null;
}

/**
 * Subconjunto de `public.orders` usado nas mensagens.
 *
 * Números aceitam `string` porque colunas `numeric` voltam como texto em parte
 * das versões do PostgREST — tudo é convertido com `toNumber`.
 */
export interface OrderNotificationOrder {
  id: string;
  status?: string | null;
  items?: unknown;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_address?: WhatsAppOrderAddress | null;
  subtotal?: number | string | null;
  delivery_fee?: number | string | null;
  total?: number | string | null;
  payment_method?: string | null;
  meal_voucher?: string | null;
  /** Tipo do cartão na entrega (`credito` | `debito`, migração 20261116000001). */
  card_type?: string | null;
  /** Bandeira do cartão escolhida na entrega (migração 20261116000001). */
  card_brand?: string | null;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001) — valor
   * já somado em `total`. `0`/ausente = pedido sem a taxa.
   */
  return_fee_amount?: number | string | null;
  /** O entregador precisa levar e devolver a maquininha. */
  requires_pos_terminal?: boolean | null;
  /** O entregador recebe dinheiro e precisa devolvê-lo à loja. */
  requires_cash_return?: boolean | null;
  /** Motivo do retorno em dinheiro (`return_fee` | `payment_on_delivery`). */
  cash_return_reason?: string | null;
  change_for?: number | string | null;
  notes?: string | null;
  cancellation_reason?: string | null;
  estimated_delivery_time?: string | null;
  /**
   * Modalidade do pedido (`entrega` | `retirada`, migração 20261113000001).
   * Ausente em pedidos antigos — nesse caso a modalidade é inferida pelo
   * endereço (sem endereço = retirada).
   */
  delivery_type?: string | null;
  /** Pontos creditados ao finalizar (migração 20261118000001). */
  loyalty_points_earned?: number | string | null;
}

/**
 * Resumo de fidelidade anexado à mensagem de status.
 *
 * Montado pela rota `PUT /api/orders` logo após creditar/estornar os pontos —
 * assim o cliente recebe o saldo atualizado na mesma mensagem da etapa.
 */
export interface OrderNotificationLoyaltySummary {
  /** Pontos creditados nesta finalização (0 quando nada foi creditado). */
  pointsEarned: number;
  /** Saldo do cliente depois da movimentação. */
  balance: number;
  /** Quanto falta para o próximo prêmio (0 = já há prêmio disponível). */
  nextRewardRemaining: number;
  /** Rótulo do prêmio, ex.: "R$ 10,00 de desconto" ou "Pizza grátis". */
  rewardLabel: string;
  /**
   * Modalidade ativa no momento da movimentação (`points` | `orders`).
   * Ausente = por pontos (mensagens antigas continuam iguais).
   */
  rewardMode?: LoyaltyRewardMode | null;
  /** Pedidos contabilizados no ciclo (modo por pedidos). */
  ordersCount?: number;
  /** Meta do ciclo, ex.: 10 (modo por pedidos). */
  ordersPerReward?: number;
  /** Pedidos que faltam para o próximo prêmio (0 = prêmio disponível). */
  ordersRemaining?: number;
  /** Prêmios de produto grátis conquistados e não usados. */
  freeRewardsAvailable?: number;
  /** `true` quando ESTE pedido fechou o ciclo e liberou um prêmio. */
  rewardUnlocked?: boolean;
  /** `true` no cancelamento quando o prêmio usado no pedido voltou. */
  rewardReturned?: boolean;
  /**
   * Quantos itens grátis o prêmio entrega (modo por pedidos, migração
   * 20261121000001). Usado para deixar a mensagem explícita
   * ("faltam 3 pedidos para ganhar 2 produtos grátis").
   */
  rewardQuantity?: number;
}

/** Resultado de uma tentativa de notificação. */
export interface OrderNotificationResult {
  /** `true` quando a Evolution aceitou a mensagem. */
  ok: boolean;
  /** `true` quando faltou configuração/telefone (não é erro do pedido). */
  skipped?: boolean;
  /** Motivo da falha ou da omissão (vai para o log do servidor). */
  error?: string;
  /** Status HTTP devolvido pela Evolution (`0` = rede/timeout); ausente em skip. */
  status?: number;
}

/**
 * Campos de diagnóstico de UMA tentativa de notificação.
 *
 * Vão para o log como uma linha JSON para permitir filtrar na Vercel por
 * `order_id`, `instance`, `number` ou `http_status` e responder em segundos
 * "o envio foi tentado? para qual número? o que a Evolution devolveu?".
 * A `apikey` NUNCA entra aqui (fica só no header da chamada).
 */
interface OrderNotificationLogFields {
  orderId?: string | null;
  status?: string | null;
  instance?: string | null;
  number?: string | null;
  httpStatus?: number | null;
  messageId?: string | null;
}

/** Serializa os campos de diagnóstico em uma linha JSON. */
function notificationLogFields(fields: OrderNotificationLogFields): string {
  return JSON.stringify({
    order_id: fields.orderId ?? null,
    status: fields.status ?? null,
    instance: fields.instance ?? null,
    number: fields.number ?? null,
    http_status: fields.httpStatus ?? null,
    message_id: fields.messageId ?? null,
  });
}

/**
 * `number` exatamente como foi enviado no payload da Evolution (`null` quando
 * o payload não foi montado).
 */
function payloadNumber(payload: string | undefined): string | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as { number?: unknown };
    return typeof parsed.number === "string" && parsed.number
      ? parsed.number
      : null;
  } catch {
    return null;
  }
}

/**
 * Traduz os erros mais comuns da Evolution numa frase acionável para o log.
 *
 * - `500 ... onWhatsApp`: é o Baileys sem socket, ou seja a instância está
 *   DESCONECTADA (aparece em `connectionState` como `close`) ou não existe;
 * - `401`: a `EVOLUTION_API_KEY` não é a chave da instalação em
 *   `EVOLUTION_API_URL` (nenhum envio sai, para nenhuma loja);
 * - `404`: a instância não existe naquela URL (`whatsapp_instance_name` errado
 *   ou apontando para outra instalação da Evolution).
 */
function evolutionFailureHint(status?: number, error?: string): string | null {
  const message = String(error ?? "").toLowerCase();
  if (status === 500 && message.includes("onwhatsapp")) {
    return "a instância está desconectada na Evolution (conecte o número em /painel/whatsapp-ia).";
  }
  if (status === 401) {
    return "a EVOLUTION_API_KEY não confere com a instalação em EVOLUTION_API_URL (401 Unauthorized).";
  }
  if (status === 404) {
    return "a instância não existe em EVOLUTION_API_URL (confira establishments.whatsapp_instance_name).";
  }
  return null;
}

/**
 * Registra uma notificação omitida e devolve o resultado correspondente.
 *
 * Omitir NÃO é erro do pedido (falta de telefone, loja sem instância etc.):
 * apenas um aviso em `console.warn`, para o operador entender por que a
 * mensagem não chegou. Por isso `skipped: true` e `ok: false`.
 */
function skipNotification(
  event: string,
  reason: string,
  fields: OrderNotificationLogFields = {}
): OrderNotificationResult {
  console.warn(
    `[whatsapp:pedido] ${event} ignorado: ${reason}`,
    notificationLogFields(fields)
  );
  return { ok: false, skipped: true, error: reason };
}

/** Objeto simples ou `null` (JSON desconhecido vindo do banco). */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

/** Texto aparado ou `null` quando vazio/inválido. */
function readText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Número finito ou `null` (aceita `"12.90"`). */
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Itens do pedido normalizados para o formato da mensagem.
 *
 * O jsonb `orders.items` é gravado por esta mesma aplicação, mas bases legadas
 * podem ter linhas incompletas: item sem nome é descartado em vez de derrubar a
 * montagem da mensagem.
 */
function toMessageItems(raw: unknown): WhatsAppOrderItem[] {
  if (!Array.isArray(raw)) return [];

  const items: WhatsAppOrderItem[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record) continue;

    const name = readText(record.name);
    if (!name) continue;

    const unitType = normalizeProductUnit(record.unit_type);

    const addons = Array.isArray(record.addons)
      ? record.addons.flatMap((value) => {
          const addon = asRecord(value);
          const addonName = readText(addon?.name);
          if (!addonName) return [];
          return [{ name: addonName, price: toNumber(addon?.price) }];
        })
      : [];

    items.push({
      name,
      // Unidade gravada no pedido (`un` nos pedidos anteriores à migração): a
      // quantidade é decimal em peso/volume e inteira em `un`.
      quantity: normalizeQuantity(record.quantity, unitType) ?? 1,
      unit_type: unitType,
      unit_price: toNumber(record.unit_price),
      line_total: toNumber(record.line_total),
      addons,
      notes: readText(record.notes),
    });
  }
  return items;
}

/**
 * Endereço do pedido ou `null` quando não há dados suficientes — nesse caso a
 * mensagem trata o pedido como **retirada** (mesma regra do painel).
 */
function toAddress(raw: unknown): WhatsAppOrderAddress | null {
  const record = asRecord(raw);
  if (!record) return null;

  const address: WhatsAppOrderAddress = {
    street: readText(record.street),
    number: readText(record.number),
    neighborhood: readText(record.neighborhood),
    complement: readText(record.complement),
    reference: readText(record.reference),
    cep: readText(record.cep),
  };

  return address.street || address.number || address.neighborhood
    ? address
    : null;
}

/** Primeiro nome do cliente (`Maria` em `Maria Aparecida Souza`). */
function customerFirstName(value: unknown): string {
  return readText(value)?.split(/\s+/)[0] ?? "";
}

/**
 * Mensagem enviada para a LOJA quando um pedido é criado.
 *
 * Reaproveita o mesmo resumo usado no link `wa.me` do checkout
 * (`buildOrderWhatsAppMessage`), garantindo que a loja veja pedido, itens com
 * observações, total, forma de pagamento e endereço/retirada no mesmo formato
 * em qualquer canal.
 */
export function buildStoreNewOrderMessage({
  store,
  order,
}: {
  store?: OrderNotificationStore | null;
  order: OrderNotificationOrder;
}): string {
  // Retirada no balcão: a mensagem da loja nunca mostra endereço (mesmo que o
  // perfil do cliente tenha um salvo de compras anteriores).
  const isPickup = orderDeliveryType(order) === "retirada";
  return buildOrderWhatsAppMessage({
    orderId: order.id,
    establishmentName: readText(store?.name),
    customerName: readText(order.customer_name) ?? "Cliente",
    customerPhone: readText(order.customer_phone),
    items: toMessageItems(order.items),
    address: isPickup ? null : toAddress(order.customer_address),
    deliveryType: order.delivery_type ?? (isPickup ? "retirada" : "entrega"),
    subtotal: toNumber(order.subtotal) ?? 0,
    deliveryFee: toNumber(order.delivery_fee) ?? 0,
    total: toNumber(order.total) ?? 0,
    paymentMethod: readText(order.payment_method) ?? "",
    mealVoucher: readText(order.meal_voucher),
    cardType: readText(order.card_type),
    cardBrand: readText(order.card_brand),
    changeFor: toNumber(order.change_for),
    // Taxa de retorno no pagamento na entrega (migração 20261226000001): a
    // mensagem da loja discrimina a taxa e diz o que precisa voltar.
    returnFee: toNumber(order.return_fee_amount) ?? 0,
    requiresPosTerminal: order.requires_pos_terminal === true,
    requiresCashReturn: order.requires_cash_return === true,
    cashReturnReason: readText(order.cash_return_reason),
    notes: readText(order.notes),
    estimatedDeliveryTime: readText(order.estimated_delivery_time),
  });
}

/** "1 pedido" / "N pedidos". */
function ordersLabel(count: number): string {
  const safe = Math.max(0, Math.trunc(Number(count) || 0));
  return `${safe} ${safe === 1 ? "pedido" : "pedidos"}`;
}

/**
 * Texto do prêmio com a quantidade configurada.
 *
 * `rewardLabel` pode já vir com a quantidade ("2x Pizza grátis") ou apenas com
 * o produto ("Pizza grátis"); neste caso prefixamos para o cliente entender que
 * ganhou mais de um item.
 */
function ordersRewardGoalLabel(
  loyalty: OrderNotificationLoyaltySummary
): string {
  const quantity = Math.max(
    1,
    Math.trunc(Number(loyalty.rewardQuantity) || 1)
  );
  const label = loyalty.rewardLabel || "1 produto grátis";
  // O rótulo já traz a quantidade ("2x Pizza grátis" / "2 produtos grátis").
  if (quantity <= 1 || new RegExp(`^${quantity}x?\\s`).test(label)) return label;
  return `${quantity}x ${label}`;
}

/**
 * Linha de fidelidade no modo por pedidos (produto grátis a cada N pedidos).
 *
 * Exemplos:
 * - finalizado no meio do ciclo: "⭐ Fidelidade: 3 de 10 pedidos. Faltam 7...";
 * - finalizado fechando o ciclo: "🎉 ... Você ganhou 2 produtos grátis!";
 * - cancelado: "⭐ A contagem deste pedido foi desfeita...".
 */
function buildOrdersLoyaltyLine(
  loyalty: OrderNotificationLoyaltySummary,
  status: string | null
): string {
  const per = Math.max(1, Math.trunc(Number(loyalty.ordersPerReward) || 1));
  const count = Math.max(0, Math.trunc(Number(loyalty.ordersCount) || 0));
  const cycle = count % per;
  const remaining = Math.max(
    0,
    Math.trunc(Number(loyalty.ordersRemaining) || 0)
  );
  const freeRewards = Math.max(
    0,
    Math.trunc(Number(loyalty.freeRewardsAvailable) || 0)
  );
  const goalLabel = ordersRewardGoalLabel(loyalty);

  if (status === "cancelado") {
    const returned = loyalty.rewardReturned
      ? ` Seu prêmio (${goalLabel}) voltou para você.`
      : "";
    return (
      `\n⭐ A contagem deste pedido na fidelidade foi desfeita.` +
      ` Você está com ${cycle} de ${ordersLabel(per)} no ciclo.${returned}`
    );
  }

  if (status !== "finalizado") return "";

  if (loyalty.rewardUnlocked) {
    const extra =
      freeRewards > 1 ? ` Você tem ${freeRewards} prêmios disponíveis.` : "";
    return (
      `\n🎉 Este pedido completou seu ciclo de fidelidade!` +
      ` Você ganhou ${goalLabel}.${extra}` +
      `\nUse o prêmio no próximo pedido pelo site.`
    );
  }

  if (freeRewards > 0) {
    return (
      `\n🎁 Você tem ${freeRewards === 1 ? "um prêmio" : `${freeRewards} prêmios`}` +
      ` disponível(is): ${goalLabel}. Use no próximo pedido!`
    );
  }

  return (
    `\n⭐ Fidelidade: ${cycle} de ${ordersLabel(per)} no ciclo.` +
    ` Faltam ${ordersLabel(remaining)} para ganhar ${goalLabel}.`
  );
}

/**
 * Linha de fidelidade da mensagem de status.
 *
 * Vazia quando a rota não informou o resumo (programa desligado, pedido sem
 * telefone ou base sem as migrações de fidelidade) — a mensagem original da
 * etapa continua idêntica nesses casos.
 */
function buildLoyaltyStatusLine(
  loyalty: OrderNotificationLoyaltySummary | null | undefined,
  status: string | null
): string {
  if (!loyalty) return "";

  if (loyalty.rewardMode === "orders") {
    return buildOrdersLoyaltyLine(loyalty, status);
  }

  if (status === "finalizado") {
    const earned =
      loyalty.pointsEarned > 0
        ? `\n⭐ Você ganhou ${loyaltyPointsLabel(
            loyalty.pointsEarned
          )} de fidelidade! Saldo: ${loyaltyPointsLabel(loyalty.balance)}.`
        : `\n⭐ Saldo de fidelidade: ${loyaltyPointsLabel(loyalty.balance)}.`;

    const next =
      loyalty.nextRewardRemaining <= 0
        ? `\n🎁 Você já tem um prêmio disponível: ${loyalty.rewardLabel}.`
        : `\nFaltam ${loyaltyPointsLabel(
            loyalty.nextRewardRemaining
          )} para o próximo prêmio (${loyalty.rewardLabel}).`;

    return `${earned}${next}`;
  }

  if (status === "cancelado") {
    return `\n⭐ Os pontos de fidelidade deste pedido foram devolvidos. Saldo: ${loyaltyPointsLabel(
      loyalty.balance
    )}.`;
  }

  return "";
}

/**
 * Mensagem amigável para o CLIENTE em cada etapa do pedido.
 *
 * Retorna `null` quando o status não tem mensagem automática (ou é
 * desconhecido) — nada é enviado nesse caso.
 *
 * Os aliases aceitos na borda (`em_preparo`, `confirmado`, `saiu_para_entrega`,
 * `concluido`) são normalizados para o status canônico antes da escolha do
 * texto (ver `lib/types.ts`).
 */
export function buildCustomerStatusMessage({
  store,
  order,
  status,
  loyalty,
}: {
  store?: OrderNotificationStore | null;
  order: OrderNotificationOrder;
  status?: string | null;
  /** Resumo de fidelidade (saldo após a movimentação) — opcional. */
  loyalty?: OrderNotificationLoyaltySummary | null;
}): string | null {
  const nextStatus = normalizeOrderStatus(status ?? order.status);
  if (!nextStatus) return null;

  const code = orderShortCode(order.id);
  const storeName = readText(store?.name);
  const firstName = customerFirstName(order.customer_name);
  const greeting = firstName ? `Olá, ${firstName}!` : "Olá!";
  const storeSuffix = storeName ? ` na ${storeName}` : "";

  const estimate = readText(order.estimated_delivery_time);
  // Retirada no balcão: a previsão é de retirada, não de entrega.
  const isPickup = orderDeliveryType(order) === "retirada";
  const estimateLine = estimate
    ? `\nPrevisão de ${isPickup ? "retirada" : "entrega"}: ${estimate}`
    : "";

  // Linha de fidelidade (vazia quando o resumo não foi informado pela rota).
  const loyaltyLine = buildLoyaltyStatusLine(loyalty, nextStatus);

  switch (nextStatus) {
    case "pendente":
      return (
        `${greeting} Seu pedido ${code}${storeSuffix} foi *recebido* e está ` +
        "aguardando a confirmação da loja."
      );
    case "preparando":
      return (
        `${greeting} Seu pedido ${code}${storeSuffix} foi *confirmado* e já ` +
        `começou a ser preparado! 🍕${estimateLine}`
      );
    case "entrega":
      return isPickup
        ? `${greeting} Seu pedido ${code}${storeSuffix} está *pronto para buscar* no balcão! 🛍️${estimateLine}`
        : `${greeting} Seu pedido ${code}${storeSuffix} *saiu para entrega*! 🛵${estimateLine}`;
    case "finalizado":
      return isPickup
        ? `${greeting} Seu pedido ${code}${storeSuffix} foi *finalizado* (retirado no balcão). ` +
            `Obrigado pela preferência e bom apetite! 😋${loyaltyLine}`
        : `${greeting} Seu pedido ${code}${storeSuffix} foi *finalizado*. ` +
            `Obrigado pela preferência e bom apetite! 😋${loyaltyLine}`;
    case "cancelado": {
      const reason = readText(order.cancellation_reason);
      const reasonLine = reason ? `\nMotivo: ${reason}` : "";
      return (
        `${greeting} Seu pedido ${code}${storeSuffix} foi *cancelado*.` +
        `${reasonLine}${loyaltyLine}\nSe precisar de ajuda, é só responder esta mensagem.`
      );
    }
    default:
      return null;
  }
}

/**
 * Envio único (instância + telefone + texto). Centraliza as validações que valem
 * para qualquer notificação:
 * - sem instância configurada a loja não tem WhatsApp conectado → omite;
 * - telefone vazio/inválido → omite (a Evolution nem é chamada);
 * - falha da Evolution → imprime status HTTP, payload exato e resposta da API e
 *   devolve `ok: false` (o pedido segue normalmente).
 */
async function sendOrderNotification({
  store,
  phone,
  text,
  event,
  orderId,
  status,
}: {
  store?: OrderNotificationStore | null;
  phone: string | null;
  text: string;
  event: string;
  /** Id do pedido (só para o log — cruza com `orders.id`). */
  orderId?: string | null;
  /** Status do pedido no momento do envio (só para o log). */
  status?: string | null;
}): Promise<OrderNotificationResult> {
  const instanceName = normalizeWhatsappInstanceName(
    store?.whatsapp_instance_name
  );
  if (!instanceName) {
    return skipNotification(
      event,
      "a loja não tem instância da Evolution API configurada (establishments.whatsapp_instance_name).",
      { orderId, status }
    );
  }

  if (!phone) {
    return skipNotification(event, "o telefone de destino está vazio.", {
      orderId,
      status,
      instance: instanceName,
    });
  }

  // Aviso SEM bloquear: fixo/DDD fora do padrão de celular costuma ser recusado
  // pela Evolution com `400 Bad Request`. O cliente já chega validado (só
  // celular); este log cobre o destino da loja (whatsapp/phone cadastrados).
  if (!isWhatsAppMobileNumber(phone)) {
    console.warn(
      `[whatsapp:pedido] ${event}: o destino ${phone} não parece um celular brasileiro — a Evolution API pode recusar o envio (HTTP 400).`,
      notificationLogFields({
        orderId,
        status,
        instance: instanceName,
        number: phone,
      })
    );
  }

  const result = await sendWhatsappText({
    instanceName,
    phone,
    text,
    timeoutMs: ORDER_NOTIFICATION_TIMEOUT_MS,
  });

  // Número que REALMENTE foi no corpo do `sendText` (o `phone` já chega
  // normalizado, mas o payload é a fonte da verdade do que saiu daqui).
  const sentNumber = payloadNumber(result.payload) ?? phone;

  if (!result.ok) {
    // `http_status: 0` = a chamada nem chegou na Evolution (rede/timeout de
    // `ORDER_NOTIFICATION_TIMEOUT_MS`); `4xx/5xx` = a Evolution recusou.
    const hint = evolutionFailureHint(result.status, result.error);
    console.warn(
      `[whatsapp:pedido] ${event} não enviado (HTTP ${
        result.status ?? "sem resposta"
      }): ${result.error ?? "erro desconhecido"}${
        hint ? ` — ${hint}` : ""
      }`,
      notificationLogFields({
        orderId,
        status,
        instance: instanceName,
        number: sentNumber,
        httpStatus: result.status ?? null,
      })
    );
    // Payload exato + resposta bruta: é isto que revela o motivo real do
    // `400 Bad Request` (a Evolution manda o detalhe em `message: [...]`).
    if (result.payload) {
      console.warn(
        "[whatsapp:pedido] payload enviado à Evolution:",
        result.payload
      );
    }
    if (result.responseBody) {
      console.warn("[whatsapp:pedido] resposta da Evolution:", result.responseBody);
    }
    return {
      ok: false,
      status: result.status,
      error: result.error ?? "Falha ao enviar a mensagem.",
    };
  }

  console.info(
    `[whatsapp:pedido] ${event} enviado (instância ${instanceName}, número ${sentNumber}, HTTP ${
      result.status ?? "sem status"
    }).`,
    notificationLogFields({
      orderId,
      status,
      instance: instanceName,
      number: sentNumber,
      httpStatus: result.status ?? null,
      messageId: result.messageId ?? null,
    })
  );
  return { ok: true, status: result.status };
}

/**
 * Notifica a LOJA sobre um pedido recém-criado.
 *
 * Destino: `establishments.whatsapp` com fallback para `establishments.phone`
 * (mesma regra do resumo do checkout, ver `resolveStoreWhatsAppNumber`).
 */
export async function notifyStoreNewOrder({
  store,
  order,
}: {
  store?: OrderNotificationStore | null;
  order: OrderNotificationOrder;
}): Promise<OrderNotificationResult> {
  const event = `novo pedido ${orderShortCode(order.id)}`;

  // Resolvido antes do texto: sem destino a mensagem nem é montada.
  const phone = resolveStoreWhatsAppNumber(store ?? null);
  if (!phone) {
    return skipNotification(
      event,
      "a loja não tem WhatsApp/telefone válido cadastrado.",
      { orderId: order.id, status: order.status ?? null }
    );
  }

  return sendOrderNotification({
    store,
    phone,
    text: buildStoreNewOrderMessage({ store, order }),
    event,
    orderId: order.id,
    status: order.status ?? null,
  });
}

/**
 * Notifica o CLIENTE sobre o novo status do pedido.
 *
 * Só envia quando o status tem texto próprio (ver `buildCustomerStatusMessage`)
 * e o pedido tem celular válido em `customer_phone`.
 */
export async function notifyCustomerOrderStatus({
  store,
  order,
  status,
  loyalty,
}: {
  store?: OrderNotificationStore | null;
  order: OrderNotificationOrder;
  status?: string | null;
  loyalty?: OrderNotificationLoyaltySummary | null;
}): Promise<OrderNotificationResult> {
  const nextStatus = normalizeOrderStatus(status ?? order.status);
  if (!nextStatus) {
    return skipNotification(
      `pedido ${orderShortCode(order.id)}`,
      "status desconhecido — nenhuma mensagem foi enviada.",
      { orderId: order.id }
    );
  }

  const event = `status ${nextStatus} do pedido ${orderShortCode(order.id)}`;

  const text = buildCustomerStatusMessage({
    store,
    order,
    status: nextStatus,
    loyalty,
  });
  if (!text) {
    return skipNotification(
      event,
      `o status "${nextStatus}" não tem mensagem automática.`,
      { orderId: order.id, status: nextStatus }
    );
  }

  // 1) O telefone precisa existir no pedido: pedidos antigos/importados podem
  //    não ter `customer_phone`. Sem ele não há como notificar — e isso NÃO é
  //    erro do pedido (`PUT /api/orders` continua respondendo com sucesso).
  const rawPhone = readText(order.customer_phone);
  if (!rawPhone) {
    return skipNotification(
      event,
      "o pedido não tem telefone do cliente (orders.customer_phone vazio).",
      { orderId: order.id, status: nextStatus }
    );
  }

  // 2) Sanitização antes de qualquer chamada HTTP: máscara fora, DDI 55 + DDD
  //    válidos e nono dígito no celular (completa o formato antigo de 8 dígitos).
  //    Fixo, número incompleto ou fora do padrão é ignorado aqui — a Evolution
  //    responderia `400 Bad Request` e o log ficaria só com a frase do status.
  const phone = normalizeWhatsAppMobileNumber(rawPhone);
  if (!phone) {
    return skipNotification(
      event,
      `telefone do cliente não é um celular brasileiro válido para WhatsApp: "${rawPhone}".`,
      { orderId: order.id, status: nextStatus }
    );
  }

  return sendOrderNotification({
    store,
    phone,
    text,
    event,
    orderId: order.id,
    status: nextStatus,
  });
}

/**
 * Notificação de mudança de etapa com proteção contra repetição.
 *
 * Reenviar o MESMO status (ex.: o operador só ajustou a previsão de entrega no
 * painel) não pode virar mensagem duplicada para o cliente.
 */
export async function notifyOrderStatusChange({
  store,
  order,
  previousStatus,
  loyalty,
}: {
  store?: OrderNotificationStore | null;
  order: OrderNotificationOrder;
  previousStatus?: string | null;
  /** Resumo de fidelidade (saldo após crédito/estorno) — opcional. */
  loyalty?: OrderNotificationLoyaltySummary | null;
}): Promise<OrderNotificationResult> {
  const previous = normalizeOrderStatus(previousStatus);
  const next = normalizeOrderStatus(order.status);

  if (next && previous === next) {
    return { ok: false, skipped: true, error: "O status não mudou." };
  }

  return notifyCustomerOrderStatus({ store, order, status: next, loyalty });
}

/**
 * Carrega as colunas da loja usadas nas notificações.
 *
 * `select("*")` mantém a tolerância a bases sem as migrações mais recentes
 * (mesmo padrão de `POST /api/orders`); os campos são lidos de forma defensiva.
 */
export async function fetchOrderNotificationStore(
  admin: SupabaseClient,
  establishmentId: string | null | undefined
): Promise<OrderNotificationStore | null> {
  const id = typeof establishmentId === "string" ? establishmentId.trim() : "";
  if (!id) return null;

  const { data, error } = await admin
    .from("establishments")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) {
    console.error(
      "[whatsapp:pedido] falha ao carregar a loja para notificação:",
      error.message
    );
    return null;
  }

  const row = asRecord(data);
  if (!row) return null;

  return {
    name: readText(row.name),
    whatsapp: readText(row.whatsapp),
    phone: readText(row.phone),
    whatsapp_instance_name: readText(row.whatsapp_instance_name),
  };
}
