/**
 * Criação do pedido do PDV de balcão (`/painel/pdv`) a partir do carrinho.
 *
 * Módulo de SERVIDOR (usa `createAdminClient` + `lib/inStoreOrderItems`):
 * compartilhado por `POST /api/pdv/checkout` (venda quitada de uma vez) e por
 * `POST /api/pdv/payments` (venda em pagamento parcial). Os dois caminhos
 * precisam das MESMAS regras de canal, desconto, entrega e mesa — manter as
 * duas rotas com cópias próprias faria as regras divergirem, então a montagem
 * do pedido ficou aqui.
 *
 * Fluxo em duas etapas (o checkout calcula os pagamentos entre elas):
 *  1. `buildPdvOrderDraft` valida o corpo e devolve o "rascunho" do pedido —
 *     itens remontados pelo banco, desconto, taxa de entrega, cliente, mesa e
 *     totais (o total do navegador nunca é aceito);
 *  2. `insertPdvOrder` grava o pedido com o status de pagamento escolhido
 *     (`pago`, `pendente` ou `parcial`), ocupa a mesa e devolve id/senha/status.
 */

import { NextResponse } from "next/server";
import type { CardType } from "@/lib/cardBrands";
import type { CashAdminClient } from "@/lib/cashRegister";
import { buildInStoreOrderItems } from "@/lib/inStoreOrderItems";
import type { InStorePaymentMethod } from "@/lib/paymentLabels";
import {
  computePdvDiscount,
  formatPdvSenha,
  normalizePdvDiscountType,
  normalizePdvServiceChannel,
  pdvChannelDeliveryType,
  pdvChannelRequiresAddress,
  roundCurrency,
  startOfStoreDayIso,
  type PdvServiceChannel,
} from "@/lib/pdv";
import type { OrderStatus, PanelOrderItem } from "@/lib/types";

/** Teto de desconto digitado (R$ 1 milhão) — proteção contra dedo no teclado. */
const MAX_DISCOUNT = 1_000_000;

/** Teto da taxa de entrega digitada no PDV (R$ 1.000,00). */
const MAX_DELIVERY_FEE = 1000;

/** Corpo do checkout/pagamento parcial (campos do carrinho). */
export interface PdvOrderBody {
  /** Estabelecimento alvo (obrigatório para o `super_admin`). */
  establishment_id?: string;
  /** `counter` (padrão) | `pickup` | `delivery` | `table`. */
  service_channel?: string;
  /** Itens do carrinho (`lib/inStoreOrderItems`). */
  items?: unknown;
  /** `value` (R$) | `percent` (%). */
  discount_type?: string;
  /** Valor do desconto (R$ ou percentual de 0 a 100). */
  discount_value?: unknown;
  /** Nome do cliente (obrigatório no Delivery). */
  customer_name?: string;
  /** Telefone do cliente (obrigatório no Delivery). */
  customer_phone?: string;
  /** Endereço de entrega (obrigatório no Delivery). */
  customer_address?: unknown;
  /** Taxa de entrega em R$ (somente Delivery). */
  delivery_fee?: unknown;
  /** Mesa da venda (obrigatório no canal `table`). */
  table_id?: string;
  /**
   * Canal Mesa: `true` (padrão) lança na comanda sem receber agora; `false`
   * recebe no ato (movimenta a gaveta, como no balcão).
   */
  payment_on_account?: unknown;
  /** Observação geral da venda. */
  notes?: string;
  /** `false` = não manda para a cozinha (pedido já sai `finalizado`). */
  send_to_kitchen?: unknown;
}

/**
 * Endereço de entrega digitado no PDV.
 *
 * As chaves são as mesmas lidas pelo checkout público e pelo rastreio
 * (`customer_address.street`/`number`/`neighborhood`/`complement`/`reference`),
 * então o pedido criado no balcão aparece igual ao feito pelo cliente.
 */
export interface PdvDeliveryAddress {
  street: string;
  number: string;
  neighborhood: string;
  complement: string;
  reference: string;
  city: string;
  state: string;
  zip_code: string;
}

/** Mesa carregada no canal `table` (somente os campos usados aqui). */
export interface PdvTableRow {
  id: string;
  establishment_id?: string | null;
  label: string;
  status?: string | null;
  session_started_at?: string | null;
}

/** Rascunho validado do pedido (antes de gravar no banco). */
export interface PdvOrderDraft {
  /** Canal escolhido (`orders.service_channel`). */
  channel: PdvServiceChannel;
  /** `true` somente no Delivery. */
  requiresAddress: boolean;
  /** Itens remontados pelo banco (é o que vai para `orders.items`). */
  items: PanelOrderItem[];
  subtotal: number;
  /** Desconto efetivo em R$ (recalculado sobre o subtotal real). */
  discount: number;
  /** Taxa de entrega em R$ (0 fora do Delivery). */
  deliveryFee: number;
  /** Total da venda (subtotal - desconto + taxa de entrega). */
  total: number;
  /** Nome de exibição no Kanban/cupom (já com o fallback do canal). */
  customerName: string;
  customerPhone: string;
  /** Endereço validado (somente Delivery; `null` nos demais canais). */
  address: PdvDeliveryAddress | null;
  table: PdvTableRow | null;
  notes: string;
  sendToKitchen: boolean;
  /** Status inicial: `pendente` (vai para a cozinha) ou `finalizado`. */
  orderStatus: OrderStatus;
  /** `true` quando a venda da mesa fica para o fechamento da conta. */
  payOnAccount: boolean;
}

/** Resultado da montagem do rascunho: rascunho pronto ou erro HTTP. */
export type BuildPdvOrderDraftResult =
  | { ok: true; draft: PdvOrderDraft }
  | { ok: false; response: NextResponse };

/** Dados de pagamento gravados no pedido no momento da criação. */
export interface PdvOrderPaymentStamp {
  /** `pago` (quitado na hora), `pendente` (comanda da mesa) ou `parcial`. */
  paymentStatus: string;
  /** Forma predominante gravada em `orders.payment_method`. */
  paymentMethod: InStorePaymentMethod;
  cardType: CardType | null;
  cardBrand: string | null;
  /** Valor entregue em dinheiro quando há troco (senão `null`). */
  changeFor: number | null;
}

/** Pedido criado pelo PDV (identificadores usados na resposta/cupom). */
export interface CreatedPdvOrder {
  id: string;
  /** Número curto do pedido ("#a1b2c3d4"), igual ao Kanban. */
  number: string;
  /** Senha do balcão ("007") — `null` fora do balcão ou sem contagem. */
  senha: string | null;
  createdAt: string;
  status: OrderStatus;
}

/** Resultado da gravação do pedido: pedido criado ou erro HTTP. */
export type InsertPdvOrderResult =
  | { ok: true; order: CreatedPdvOrder }
  | { ok: false; response: NextResponse };

/** Lê o valor do desconto (aceita "10,50" além de número). */
function readDiscountValue(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_DISCOUNT) : 0;
  }
  if (typeof value === "string") {
    const raw = Number(value.trim().replace(/\./g, "").replace(",", "."));
    return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_DISCOUNT) : 0;
  }
  return 0;
}

/** Texto curto normalizado (trim + limite de tamanho). */
export function readText(value: unknown, maxLength = 120): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

/** Taxa de entrega em R$ (0 quando ausente/inválida; teto `MAX_DELIVERY_FEE`). */
function readDeliveryFee(value: unknown): number {
  return Math.min(readDiscountValue(value), MAX_DELIVERY_FEE);
}

/** Endereço de entrega a partir do JSON do navegador/banco. */
export function readPdvAddress(value: unknown): PdvDeliveryAddress | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  return {
    street: readText(raw.street, 160),
    number: readText(raw.number, 20),
    neighborhood: readText(raw.neighborhood, 80),
    complement: readText(raw.complement, 80),
    reference: readText(raw.reference, 160),
    city: readText(raw.city, 80),
    state: readText(raw.state, 40),
    zip_code: readText(raw.zip_code ?? raw.zip, 20),
  };
}

/** `true` quando o endereço tem o mínimo para a entrega (rua, número, bairro). */
function isAddressComplete(address: PdvDeliveryAddress | null): boolean {
  return Boolean(
    address && address.street && address.number && address.neighborhood
  );
}

/**
 * Próxima senha do balcão do dia.
 *
 * Conta os pedidos de balcão criados desde a meia-noite local
 * (`startOfStoreDayIso`) + 1. Duas vendas simultâneas podem repetir a senha —
 * ela é um identificador visual do cupom, não uma chave única.
 *
 * Devolve `null` quando a contagem não é possível (ex.: coluna
 * `service_channel` ainda não existe na base) — o cupom sai sem senha.
 */
async function nextCounterSenha(
  client: CashAdminClient,
  establishmentId: string
): Promise<string | null> {
  const { count, error } = await client
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("establishment_id", establishmentId)
    .eq("service_channel", "counter")
    .gte("created_at", startOfStoreDayIso());

  if (error) return null;
  return formatPdvSenha((count ?? 0) + 1);
}

/**
 * Valida o corpo do PDV e monta o rascunho do pedido (sem gravar nada).
 *
 * Erros de validação (itens, entrega, mesa) voltam prontos como resposta HTTP
 * — o chamador só precisa devolver `response`.
 */
export async function buildPdvOrderDraft(
  adminClient: CashAdminClient,
  establishmentId: string,
  body: PdvOrderBody
): Promise<BuildPdvOrderDraftResult> {
  const fail = (error: string, status = 400) => ({
    ok: false as const,
    response: NextResponse.json({ error }, { status }),
  });

  // ---- Canal de atendimento -------------------------------------------------
  const channel = normalizePdvServiceChannel(body.service_channel);
  const requiresAddress = pdvChannelRequiresAddress(channel);

  // ---- Itens: preços sempre recalculados a partir do banco ------------------
  const built = await buildInStoreOrderItems(establishmentId, body.items);
  if (!built.ok) return fail(built.error);
  const subtotal = built.subtotal;

  // ---- Desconto sobre o subtotal real + taxa de entrega ---------------------
  // A taxa só existe no Delivery: nos demais canais o valor do navegador é
  // ignorado (o pedido nunca cobra frete de balcão/retirada/mesa).
  const discount = computePdvDiscount(
    subtotal,
    normalizePdvDiscountType(body.discount_type),
    readDiscountValue(body.discount_value)
  );
  const deliveryFee = requiresAddress ? readDeliveryFee(body.delivery_fee) : 0;
  const total = roundCurrency(Math.max(0, subtotal - discount + deliveryFee));

  // ---- Cliente e endereço ---------------------------------------------------
  const customerNameInput = readText(body.customer_name, 80);
  const customerPhone = readText(body.customer_phone, 30);
  const address = requiresAddress ? readPdvAddress(body.customer_address) : null;

  if (requiresAddress) {
    if (!customerNameInput) {
      return fail("Informe o nome do cliente para a entrega.");
    }
    if (!customerPhone) {
      return fail("Informe o telefone do cliente para a entrega.");
    }
    if (!isAddressComplete(address)) {
      return fail("Informe o endereço de entrega (rua, número e bairro).");
    }
  }

  // ---- Mesa do salão (canal `table`) ---------------------------------------
  let table: PdvTableRow | null = null;
  if (channel === "table") {
    const tableId = readText(body.table_id, 64);
    if (!tableId) {
      return fail("Selecione a mesa que vai receber o pedido.");
    }

    const { data: tableData, error: tableError } = await adminClient
      .from("restaurant_tables")
      .select("id, establishment_id, label, status, session_started_at")
      .eq("id", tableId)
      .eq("establishment_id", establishmentId)
      .maybeSingle();

    if (tableError) {
      const message = tableError.message ?? "Falha ao carregar a mesa.";
      return fail(
        /does not exist|could not find|schema cache/i.test(message)
          ? "Mesas indisponíveis: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase."
          : message
      );
    }
    if (!tableData) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: "Mesa não encontrada neste estabelecimento." },
          { status: 404 }
        ),
      };
    }
    table = tableData as PdvTableRow;
  }

  // ---- Status inicial / nome de exibição ------------------------------------
  const payOnAccount = channel === "table" && body.payment_on_account !== false;
  const sendToKitchen = body.send_to_kitchen !== false;
  const orderStatus: OrderStatus = sendToKitchen ? "pendente" : "finalizado";
  const notes = (body.notes ?? "").trim().slice(0, 500);

  const customerName =
    customerNameInput ||
    (channel === "table" ? (table?.label ?? "").trim() : "") ||
    (channel === "pickup"
      ? "Retirada"
      : channel === "delivery"
        ? "Delivery"
        : "Balcão");

  return {
    ok: true,
    draft: {
      channel,
      requiresAddress,
      items: built.items,
      subtotal,
      discount,
      deliveryFee,
      total,
      customerName,
      customerPhone,
      address,
      table,
      notes,
      sendToKitchen,
      orderStatus,
      payOnAccount,
    },
  };
}

/**
 * Grava o pedido do PDV no banco e ocupa a mesa (quando houver).
 *
 * O insert tolera bases com migrações pendentes: as colunas opcionais
 * (`card_type`, `card_brand`, `counter_senha`, `customer_phone`,
 * `payment_status`, `discount_amount`, `change_for`) são retiradas do payload e
 * o insert é repetido — fechar a venda nunca pode falhar por causa de schema
 * antigo. Já `service_channel`/`table_id`/`table_label` sem a migração do salão
 * interrompem com a mensagem de migração (gravar o canal errado é pior).
 */
export async function insertPdvOrder(
  adminClient: CashAdminClient,
  establishmentId: string,
  draft: PdvOrderDraft,
  payment: PdvOrderPaymentStamp
): Promise<InsertPdvOrderResult> {
  // A senha é do balcão (fila de retirada no local).
  const senha =
    draft.channel === "counter"
      ? await nextCounterSenha(adminClient, establishmentId)
      : null;

  const orderPayload: Record<string, unknown> = {
    establishment_id: establishmentId,
    customer_name: draft.customerName,
    customer_phone: draft.customerPhone || null,
    customer_address: draft.address ?? {},
    items: draft.items,
    subtotal: draft.subtotal,
    delivery_fee: draft.deliveryFee,
    discount_amount: draft.discount,
    total: draft.total,
    total_amount: draft.total,
    payment_method: payment.paymentMethod,
    card_type: payment.cardType,
    card_brand: payment.cardBrand,
    change_for: payment.changeFor,
    notes: draft.notes || null,
    status: draft.orderStatus,
    // Balcão/retirada/delivery nascem quitados; a comanda da mesa só é quitada
    // no fechamento (`PATCH /api/tables/orders` ou `/api/tables`).
    payment_status: payment.paymentStatus,
    // `delivery_type` continua sendo a modalidade logística: só o Delivery é
    // `entrega`; balcão, retirada e mesa gravam `retirada` (sem frete/endereço).
    delivery_type: pdvChannelDeliveryType(draft.channel),
    service_channel: draft.channel,
    table_id: draft.table?.id ?? null,
    table_label: draft.table?.label ?? null,
    // Senha do balcão persistida para reimprimir o cupom no fechamento de uma
    // venda em pagamento parcial (migração 20261221000001).
    counter_senha: senha,
  };

  let created: {
    id: string;
    created_at?: string | null;
    status?: string | null;
  } | null = null;
  let insertMessage = "Falha ao criar o pedido da venda.";
  let attemptPayload = orderPayload;

  for (let attempt = 0; attempt < 6 && !created; attempt += 1) {
    const { data, error } = await adminClient
      .from("orders")
      .insert(attemptPayload)
      .select("id, created_at, status")
      .single();

    if (!error) {
      created = data as {
        id: string;
        created_at?: string | null;
        status?: string | null;
      };
      break;
    }

    insertMessage = error.message || insertMessage;

    // Sem `service_channel`/`table_id` não há como gravar o canal escolhido:
    // pede a migração do salão em vez de criar a venda na modalidade errada.
    if (/service_channel|table_id|table_label/i.test(insertMessage)) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error:
              "Canal de atendimento indisponível: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase.",
          },
          { status: 400 }
        ),
      };
    }

    const next = { ...attemptPayload };
    let degraded = false;
    for (const column of [
      "card_type",
      "card_brand",
      "counter_senha",
      "customer_phone",
      "payment_status",
      "discount_amount",
      "change_for",
    ]) {
      if (column in next && new RegExp(column, "i").test(insertMessage)) {
        delete next[column];
        degraded = true;
      }
    }
    if (!degraded) {
      return {
        ok: false,
        response: NextResponse.json({ error: insertMessage }, { status: 400 }),
      };
    }
    attemptPayload = next;
  }

  if (!created) {
    return {
      ok: false,
      response: NextResponse.json({ error: insertMessage }, { status: 400 }),
    };
  }

  // ---- Mesa ocupada ---------------------------------------------------------
  // O pedido já existe: marcar a mesa é best-effort (se a mesa foi ocupada por
  // outra comanda no meio do caminho a venda continua válida).
  if (draft.table) {
    await adminClient
      .from("restaurant_tables")
      .update({
        status: "ocupada",
        session_started_at:
          draft.table.session_started_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", draft.table.id)
      .eq("establishment_id", establishmentId);
  }

  return {
    ok: true,
    order: {
      id: created.id,
      number: `#${created.id.slice(0, 8)}`,
      senha,
      createdAt: created.created_at ?? new Date().toISOString(),
      status: (created.status as OrderStatus | null) ?? draft.orderStatus,
    },
  };
}
