import { NextResponse } from "next/server";
import {
  CASH_REGISTER_MIGRATION_MESSAGE,
  fetchOpenCashRegister,
  isCashRegisterSchemaMissing,
  recordCashSaleMovements,
  type CashAdminClient,
} from "@/lib/cashRegister";
import { buildInStoreOrderItems } from "@/lib/inStoreOrderItems";
import { enqueueAutoOrderPrintJobs } from "@/lib/printQueue";
import {
  computePdvDiscount,
  formatPdvSenha,
  normalizePdvDiscountType,
  normalizePdvServiceChannel,
  pdvChannelDeliveryType,
  pdvChannelRequiresAddress,
  pdvServiceChannelLabel,
  planPdvPayments,
  roundCurrency,
  startOfStoreDayIso,
  type PdvServiceChannel,
} from "@/lib/pdv";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import type { CashSaleEntry, OrderStatus, PdvCheckoutResult } from "@/lib/types";

/**
 * POST /api/pdv/checkout — venda fechada no PDV (`/painel/pdv`).
 *
 * O operador escolhe o CANAL de atendimento e o servidor grava exatamente a
 * modalidade escolhida:
 *
 *  - `counter` (Balcão, padrão): cliente na loja, venda quitada na hora,
 *    `service_channel = "counter"`, `delivery_type = "retirada"`, com senha;
 *  - `pickup` (Retirada): pedido para buscar depois, sem taxa e sem endereço;
 *  - `delivery`: exige **nome, telefone e endereço**, aceita **taxa de entrega**
 *    (somada ao total) e cai no Kanban de entregas (`delivery_type = "entrega"`);
 *  - `table` (Mesa): lança na comanda da mesa (`table_id`/`table_label`),
 *    marca a mesa como ocupada e, por padrão, deixa o pagamento pendente para o
 *    fechamento da conta (`payment_on_account`); com "receber agora" funciona
 *    como o balcão (movimenta a gaveta).
 *
 * Fluxo (o servidor é a fonte da verdade de todos os valores):
 *  1. os itens são remontados a partir do banco por `lib/inStoreOrderItems`
 *     (preço, adicionais e meio a meio) — o total do navegador é ignorado;
 *  2. o desconto (R$ ou %) é recalculado sobre o subtotal real e a taxa de
 *     entrega (somente Delivery) entra no total;
 *  3. os pagamentos são alocados por forma (`planPdvPayments`) — com tipo e
 *     bandeira do cartão — e o troco só pode sair em dinheiro;
 *  4. o pedido é criado com o canal, o cliente e a mesa escolhidos;
 *  5. quando a venda é recebida agora, cada forma de pagamento entra na gaveta
 *     do turno aberto (`cash_register_movements`) — se não houver caixa aberto
 *     (ou a migração do caixa estiver pendente) a venda é concluída normalmente
 *     e a resposta traz `cash_warning`.
 *
 * `send_to_kitchen` (padrão `true`) decide o status inicial: `pendente` (vai para
 * a cozinha no Kanban) ou `finalizado` (item pronto na hora, ex.: bebida).
 */

/** Corpo esperado pelo POST. */
interface PdvCheckoutBody {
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
  /** Linhas de pagamento: `[{ method, amount, card_brand? }]`. */
  payments?: unknown;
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

/** Pedido recém-criado (campos usados na resposta). */
interface CreatedOrderRow {
  id: string;
  created_at?: string | null;
  status?: string | null;
}

/** Teto de desconto digitado (R$ 1 milhão) — proteção contra dedo no teclado. */
const MAX_DISCOUNT = 1_000_000;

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

/** Mesa carregada no canal `table` (somente os campos usados aqui). */
interface PdvTableRow {
  id: string;
  establishment_id?: string | null;
  label: string;
  status?: string | null;
  session_started_at?: string | null;
}

/**
 * Endereço de entrega digitado no PDV.
 *
 * As chaves são as mesmas lidas pelo checkout público e pelo rastreio
 * (`customer_address.street`/`number`/`neighborhood`/`complement`/`reference`),
 * então o pedido criado no balcão aparece igual ao feito pelo cliente.
 */
interface PdvDeliveryAddress {
  street: string;
  number: string;
  neighborhood: string;
  complement: string;
  reference: string;
  city: string;
  state: string;
  zip_code: string;
}

/** Teto da taxa de entrega digitada no PDV (R$ 1.000,00). */
const MAX_DELIVERY_FEE = 1000;

/** Texto curto normalizado (trim + limite de tamanho). */
function readText(value: unknown, maxLength = 120): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

/** Taxa de entrega em R$ (0 quando ausente/inválida; teto `MAX_DELIVERY_FEE`). */
function readDeliveryFee(value: unknown): number {
  return Math.min(readDiscountValue(value), MAX_DELIVERY_FEE);
}

/** Endereço de entrega a partir do JSON do navegador. */
function readAddress(value: unknown): PdvDeliveryAddress | null {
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
 * POST /api/pdv/checkout
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: PdvCheckoutBody;
  try {
    body = (await request.json()) as PdvCheckoutBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    typeof body.establishment_id === "string" ? body.establishment_id : null
  );
  if ("response" in resolved) return resolved.response;
  const establishmentId = resolved.id;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    establishmentId
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao PDV deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();

  // ---- 1) Canal de atendimento ----------------------------------------------
  const channel: PdvServiceChannel = normalizePdvServiceChannel(
    body.service_channel
  );
  const requiresAddress = pdvChannelRequiresAddress(channel);

  // ---- 2) Itens: preços sempre recalculados a partir do banco ----------------
  const built = await buildInStoreOrderItems(establishmentId, body.items);
  if (!built.ok) {
    return NextResponse.json({ error: built.error }, { status: 400 });
  }
  const subtotal = built.subtotal;

  // ---- 3) Desconto sobre o subtotal real + taxa de entrega ------------------
  // A taxa só existe no Delivery: nos demais canais o valor do navegador é
  // ignorado (o pedido nunca cobra frete de balcão/retirada/mesa).
  const discount = computePdvDiscount(
    subtotal,
    normalizePdvDiscountType(body.discount_type),
    readDiscountValue(body.discount_value)
  );
  const deliveryFee = requiresAddress ? readDeliveryFee(body.delivery_fee) : 0;
  const total = roundCurrency(Math.max(0, subtotal - discount + deliveryFee));

  // ---- 4) Cliente e endereço ------------------------------------------------
  const customerNameInput = readText(body.customer_name, 80);
  const customerPhone = readText(body.customer_phone, 30);
  const address = requiresAddress ? readAddress(body.customer_address) : null;

  if (requiresAddress) {
    if (!customerNameInput) {
      return NextResponse.json(
        { error: "Informe o nome do cliente para a entrega." },
        { status: 400 }
      );
    }
    if (!customerPhone) {
      return NextResponse.json(
        { error: "Informe o telefone do cliente para a entrega." },
        { status: 400 }
      );
    }
    if (!isAddressComplete(address)) {
      return NextResponse.json(
        { error: "Informe o endereço de entrega (rua, número e bairro)." },
        { status: 400 }
      );
    }
  }

  // ---- 5) Mesa do salão (canal `table`) ------------------------------------
  let table: PdvTableRow | null = null;
  if (channel === "table") {
    const tableId = readText(body.table_id, 64);
    if (!tableId) {
      return NextResponse.json(
        { error: "Selecione a mesa que vai receber o pedido." },
        { status: 400 }
      );
    }

    const { data: tableData, error: tableError } = await adminClient
      .from("restaurant_tables")
      .select("id, establishment_id, label, status, session_started_at")
      .eq("id", tableId)
      .eq("establishment_id", establishmentId)
      .maybeSingle();

    if (tableError) {
      const message = tableError.message ?? "Falha ao carregar a mesa.";
      return NextResponse.json(
        {
          error: /does not exist|could not find|schema cache/i.test(message)
            ? "Mesas indisponíveis: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase."
            : message,
        },
        { status: 400 }
      );
    }
    if (!tableData) {
      return NextResponse.json(
        { error: "Mesa não encontrada neste estabelecimento." },
        { status: 404 }
      );
    }
    table = tableData as PdvTableRow;
  }

  // ---- 6) Pagamento: recebido agora x lançado na comanda --------------------
  // No canal Mesa o padrão é lançar na comanda (paga no fechamento da conta);
  // `payment_on_account: false` cobra na hora, como no balcão. `total = 0` faz
  // `planPdvPayments` devolver o plano vazio (sem movimentos de gaveta).
  const payOnAccount = channel === "table" && body.payment_on_account !== false;
  const plan = planPdvPayments(body.payments, payOnAccount ? 0 : total);
  if (plan.error) {
    return NextResponse.json({ error: plan.error }, { status: 400 });
  }

  // ---- 7) Pedido ------------------------------------------------------------
  const sendToKitchen = body.send_to_kitchen !== false;
  const orderStatus: OrderStatus = sendToKitchen ? "pendente" : "finalizado";
  const notesValue = (body.notes ?? "").trim().slice(0, 500);

  // Nome de exibição no Kanban/cupom quando o operador não digita nada.
  const customerName =
    customerNameInput ||
    (channel === "table" ? (table?.label ?? "").trim() : "") ||
    (channel === "pickup"
      ? "Retirada"
      : channel === "delivery"
        ? "Delivery"
        : "Balcão");

  // Cartão do pedido: tipo/bandeira da primeira linha de cartão (a divisão por
  // forma continua em `cash_register_movements` e no cupom).
  const cardPayment = plan.payments.find((payment) => payment.cardType) ?? null;
  const paymentMethod = plan.payments.length ? plan.primaryMethod : "dinheiro";

  // A senha é do balcão (fila de retirada no local).
  const senha =
    channel === "counter"
      ? await nextCounterSenha(adminClient, establishmentId)
      : null;

  const orderPayload: Record<string, unknown> = {
    establishment_id: establishmentId,
    customer_name: customerName,
    customer_phone: customerPhone || null,
    customer_address: address ?? {},
    items: built.items,
    subtotal,
    delivery_fee: deliveryFee,
    discount_amount: discount,
    total,
    total_amount: total,
    payment_method: paymentMethod,
    card_type: cardPayment?.cardType ?? null,
    card_brand: cardPayment?.cardBrand ?? null,
    change_for: plan.changeFor,
    notes: notesValue || null,
    status: orderStatus,
    // Balcão/retirada/delivery nascem quitados; a comanda da mesa só é quitada
    // no fechamento (`PATCH /api/tables/orders` ou `/api/tables`).
    payment_status: payOnAccount ? "pendente" : "pago",
    // `delivery_type` continua sendo a modalidade logística: só o Delivery é
    // `entrega`; balcão, retirada e mesa gravam `retirada` (sem frete/endereço).
    delivery_type: pdvChannelDeliveryType(channel),
    service_channel: channel,
    table_id: table?.id ?? null,
    table_label: table?.label ?? null,
  };

  // `payment_status`/`discount_amount`/`change_for`/`card_*` podem faltar em
  // bases com migração pendente: o campo é retirado do payload e o insert é
  // repetido — fechar a venda nunca pode falhar por causa de schema antigo.
  let created: CreatedOrderRow | null = null;
  let insertMessage = "Falha ao criar o pedido da venda.";
  let attemptPayload = orderPayload;

  for (let attempt = 0; attempt < 6 && !created; attempt += 1) {
    const { data, error } = await adminClient
      .from("orders")
      .insert(attemptPayload)
      .select("id, created_at, status")
      .single();

    if (!error) {
      created = data as CreatedOrderRow;
      break;
    }

    insertMessage = error.message || insertMessage;

    // Sem `service_channel`/`table_id` não há como gravar o canal escolhido:
    // pede a migração do salão em vez de criar a venda na modalidade errada.
    if (/service_channel|table_id|table_label/i.test(insertMessage)) {
      return NextResponse.json(
        {
          error:
            "Canal de atendimento indisponível: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase.",
        },
        { status: 400 }
      );
    }

    const next = { ...attemptPayload };
    let degraded = false;
    for (const column of [
      "card_type",
      "card_brand",
      "customer_phone",
      "payment_status",
      "discount_amount",
      "change_for",
    ]) {
      if (
        column in next &&
        new RegExp(column, "i").test(insertMessage)
      ) {
        delete next[column];
        degraded = true;
      }
    }
    if (!degraded) {
      return NextResponse.json({ error: insertMessage }, { status: 400 });
    }
    attemptPayload = next;
  }

  if (!created) {
    return NextResponse.json({ error: insertMessage }, { status: 400 });
  }

  const orderId = created.id;

  // ---- 8) Mesa ocupada ------------------------------------------------------
  // O pedido já existe: marcar a mesa é best-effort (se a mesa foi ocupada por
  // outra comanda no meio do caminho a venda continua válida).
  if (table) {
    await adminClient
      .from("restaurant_tables")
      .update({
        status: "ocupada",
        session_started_at: table.session_started_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", table.id)
      .eq("establishment_id", establishmentId);
  }

  // ---- 9) Gaveta do turno aberto -------------------------------------------
  // Uma linha por forma de pagamento (com tipo e bandeira do cartão); o
  // desconto vai no primeiro movimento (`lib/cashRegister`). Cortesia (total
  // R$ 0,00) e comanda em aberto não movimentam o caixa.
  const cashWarningDefault =
    "Venda registrada sem movimentar o caixa: abra o caixa no PDV para controlar a gaveta.";
  const saleNoteParts = ["Venda PDV", pdvServiceChannelLabel(channel)];
  if (senha) saleNoteParts.push(`senha ${senha}`);
  if (payOnAccount) saleNoteParts.push("na comanda");
  const saleNote = saleNoteParts.join(" · ");

  let cashRegisterId: string | null = null;
  let cashWarning: string | null = null;

  if (plan.payments.length === 0) {
    cashWarning = null;
  } else {
    const open = await fetchOpenCashRegister(adminClient, establishmentId);

    if (open.missingSchema) {
      cashWarning = CASH_REGISTER_MIGRATION_MESSAGE;
    } else if (open.error) {
      cashWarning = `Venda registrada, mas o caixa não pôde ser consultado: ${open.error}`;
    } else if (!open.register) {
      cashWarning = cashWarningDefault;
    } else {
      const sales: CashSaleEntry[] = plan.payments.map((payment) => ({
        method: payment.method,
        amount: payment.amount,
        card_type: payment.cardType ?? null,
        card_brand: payment.cardBrand ?? null,
        discount,
        order_id: orderId,
        note: saleNote,
      }));

      const recorded = await recordCashSaleMovements(
        adminClient,
        open.register,
        establishmentId,
        sales
      );

      if (recorded.error) {
        cashWarning = isCashRegisterSchemaMissing(recorded.error)
          ? CASH_REGISTER_MIGRATION_MESSAGE
          : `Venda registrada, mas falhou o lançamento no caixa: ${recorded.error}`;
      } else {
        cashRegisterId = open.register.id;
      }
    }
  }

  // ---- 10) Fila de impressão ESC/POS (automática, best-effort) --------------
  // Segue a configuração de `/painel/configuracoes` (Impressão & Agente Local).
  // Sem setor habilitado/migração pendente nada é enfileirado e o painel usa o
  // fallback do navegador (`window.print()`), preservando o fluxo atual.
  let printQueued = false;
  let printWarning: string | null = null;
  try {
    const printOutcome = await enqueueAutoOrderPrintJobs({
      establishmentId,
      orderId,
      includeCounter: true,
      includeKitchen: sendToKitchen,
      context: {
        senha,
        service_channel: channel,
        payments: plan.payments.map((payment) => ({
          method: payment.method,
          amount: payment.amount,
          card_type: payment.cardType ?? null,
          card_brand: payment.cardBrand ?? null,
        })),
        received: plan.received,
        change: plan.change,
        cash_warning: cashWarning,
      },
    });
    printQueued = printOutcome.queued > 0;
    printWarning = printOutcome.warning;
  } catch (printError) {
    printWarning =
      "Venda registrada, mas não foi possível enfileirar a impressão ESC/POS.";
    console.warn(
      "[pdv] Falha ao enfileirar impressão ESC/POS:",
      printError
    );
  }

  const result: PdvCheckoutResult = {
    order_id: orderId,
    order_number: `#${orderId.slice(0, 8)}`,
    senha,
    created_at: created.created_at ?? new Date().toISOString(),
    status: (created.status as OrderStatus | null) ?? orderStatus,
    service_channel: channel,
    table_id: table?.id ?? null,
    table_label: table?.label ?? null,
    delivery_type: pdvChannelDeliveryType(channel),
    payment_status: payOnAccount ? "pendente" : "pago",
    customer_name: customerName,
    customer_phone: customerPhone || null,
    customer_address: address,
    subtotal,
    discount,
    delivery_fee: deliveryFee,
    total,
    payments: plan.payments.map((payment) => ({
      method: payment.method,
      amount: payment.amount,
      card_type: payment.cardType ?? null,
      card_brand: payment.cardBrand ?? null,
    })),
    card_type: cardPayment?.cardType ?? null,
    card_brand: cardPayment?.cardBrand ?? null,
    received: plan.received,
    change: plan.change,
    change_for: plan.changeFor,
    cash_register_id: cashRegisterId,
    cash_warning: cashWarning,
    print_queued: printQueued,
    print_warning: printWarning,
  };

  return NextResponse.json(result, { status: 201 });
}
