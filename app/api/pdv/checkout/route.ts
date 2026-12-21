import { NextResponse } from "next/server";
import {
  CASH_REGISTER_MIGRATION_MESSAGE,
  fetchOpenCashRegister,
  isCashRegisterSchemaMissing,
  recordCashSaleMovements,
} from "@/lib/cashRegister";
import {
  pdvChannelDeliveryType,
  pdvServiceChannelLabel,
  planPdvPayments,
} from "@/lib/pdv";
import {
  buildPdvOrderDraft,
  insertPdvOrder,
  type PdvOrderBody,
} from "@/lib/pdvOrder";
import { enqueueAutoOrderPrintJobs } from "@/lib/printQueue";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import type { CashSaleEntry, PdvCheckoutResult } from "@/lib/types";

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
 *  4. o pedido é criado com o canal, o cliente e a mesa escolhidos
 *     (`buildPdvOrderDraft` + `insertPdvOrder`, em `lib/pdvOrder` — as MESMAS
 *     regras usadas por `POST /api/pdv/payments` no pagamento parcial);
 *  5. quando a venda é recebida agora, cada forma de pagamento entra na gaveta
 *     do turno aberto (`cash_register_movements`) — se não houver caixa aberto
 *     (ou a migração do caixa estiver pendente) a venda é concluída normalmente
 *     e a resposta traz `cash_warning`.
 *
 * `send_to_kitchen` (padrão `true`) decide o status inicial: `pendente` (vai para
 * a cozinha no Kanban) ou `finalizado` (item pronto na hora, ex.: bebida).
 *
 * Para receber em parcelas (ex.: R$ 100,00 em R$ 30,00 Dinheiro + R$ 70,00
 * Crédito) o painel usa `POST /api/pdv/payments`, que cria o pedido na primeira
 * parcela com as regras daqui e lança cada parcela no caixa separadamente.
 */

/**
 * Corpo esperado pelo POST: os campos do carrinho (`PdvOrderBody`, montados
 * por `lib/pdvOrder`) + as linhas de pagamento.
 */
interface PdvCheckoutBody extends PdvOrderBody {
  /** Linhas de pagamento: `[{ method, amount, card_brand? }]`. */
  payments?: unknown;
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

  // ---- 1) Rascunho do pedido (canal, itens, desconto, cliente, mesa) --------
  // Mesmas regras de `POST /api/pdv/payments` (venda em pagamento parcial): a
  // montagem vive em `lib/pdvOrder` para as duas rotas não divergirem.
  const draftResult = await buildPdvOrderDraft(
    adminClient,
    establishmentId,
    body
  );
  if (!draftResult.ok) return draftResult.response;
  const draft = draftResult.draft;

  // ---- 2) Pagamento: recebido agora x lançado na comanda --------------------
  // No canal Mesa o padrão é lançar na comanda (paga no fechamento da conta);
  // `payment_on_account: false` cobra na hora, como no balcão. `total = 0` faz
  // `planPdvPayments` devolver o plano vazio (sem movimentos de gaveta).
  const plan = planPdvPayments(
    body.payments,
    draft.payOnAccount ? 0 : draft.total
  );
  if (plan.error) {
    return NextResponse.json({ error: plan.error }, { status: 400 });
  }

  // Cartão do pedido: tipo/bandeira da primeira linha de cartão (a divisão por
  // forma continua em `cash_register_movements` e no cupom).
  const cardPayment = plan.payments.find((payment) => payment.cardType) ?? null;
  const paymentMethod = plan.payments.length ? plan.primaryMethod : "dinheiro";

  // ---- 3) Pedido + mesa ocupada ---------------------------------------------
  const inserted = await insertPdvOrder(adminClient, establishmentId, draft, {
    paymentStatus: draft.payOnAccount ? "pendente" : "pago",
    paymentMethod,
    cardType: cardPayment?.cardType ?? null,
    cardBrand: cardPayment?.cardBrand ?? null,
    changeFor: plan.changeFor,
  });
  if (!inserted.ok) return inserted.response;
  const order = inserted.order;
  const orderId = order.id;

  // ---- 4) Gaveta do turno aberto -------------------------------------------
  // Uma linha por forma de pagamento (com tipo e bandeira do cartão); o
  // desconto vai no primeiro movimento (`lib/cashRegister`). Cortesia (total
  // R$ 0,00) e comanda em aberto não movimentam o caixa.
  const cashWarningDefault =
    "Venda registrada sem movimentar o caixa: abra o caixa no PDV para controlar a gaveta.";
  const saleNoteParts = ["Venda PDV", pdvServiceChannelLabel(draft.channel)];
  if (order.senha) saleNoteParts.push(`senha ${order.senha}`);
  if (draft.payOnAccount) saleNoteParts.push("na comanda");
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
        discount: draft.discount,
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

  // ---- 5) Fila de impressão ESC/POS (automática, best-effort) ---------------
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
      includeKitchen: draft.sendToKitchen,
      context: {
        senha: order.senha,
        service_channel: draft.channel,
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
    order_number: order.number,
    senha: order.senha,
    created_at: order.createdAt,
    status: order.status,
    service_channel: draft.channel,
    table_id: draft.table?.id ?? null,
    table_label: draft.table?.label ?? null,
    delivery_type: pdvChannelDeliveryType(draft.channel),
    payment_status: draft.payOnAccount ? "pendente" : "pago",
    customer_name: draft.customerName,
    customer_phone: draft.customerPhone || null,
    customer_address: draft.address,
    subtotal: draft.subtotal,
    discount: draft.discount,
    delivery_fee: draft.deliveryFee,
    total: draft.total,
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
