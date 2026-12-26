"use client";

import type { OrderStatus, PanelOrder } from "@/lib/types";
import {
  ORDER_STATUS_META,
  nextOrderActionLabelForOrder,
  nextOrderStatusForOrder,
  orderChannelMeta,
  orderStatusLabelForOrder,
} from "@/lib/orderStatus";
import {
  formatEstimatedDeliveryWindowLabel,
  parseEstimatedDeliveryWindow,
} from "@/lib/deliveryEstimate";
import {
  MEAL_VOUCHER_PAYMENT_METHOD,
  mealVoucherPaymentLabel,
} from "@/lib/mealVouchers";
import {
  CARD_PAYMENT_METHOD,
  cardPaymentDetailLabel,
} from "@/lib/cardBrands";
import { PIX_DIRECT_PAYMENT_METHOD } from "@/lib/pix/brcode";
import { returnInstructionLines } from "@/lib/returnFee";

interface OrderCardProps {
  order: PanelOrder;
  /** Número curto exibido (#0001…) — derivado da posição/created_at. */
  shortNumber: string;
  /** Abre o modal com os detalhes completos do pedido. */
  onOpen: (order: PanelOrder) => void;
  /** Avança o pedido para a próxima etapa direto pela API (sem abrir o modal). */
  onAdvance: (order: PanelOrder, nextStatus: OrderStatus) => void;
  /**
   * Botão **Aceitar pedido** (apenas para `pendente`).
   *
   * É o único caminho que confirma o pedido para o cliente: a criação do
   * pedido avisa somente a loja; ao aceitar, o cliente recebe a mensagem de
   * confirmação no WhatsApp.
   */
  onAccept?: (order: PanelOrder) => void;
  /** true = há uma atualização de status em andamento para este pedido. */
  isBusy?: boolean;
  /**
   * Início do arraste do card no Kanban. Quando ausente o card NÃO é
   * arrastável (ex.: usado fora do Kanban). Os botões continuam funcionando:
   * o arraste é apenas um atalho de desktop.
   */
  onDragStart?: (order: PanelOrder) => void;
  /** Fim (ou cancelamento) do arraste — limpa o estado visual no Kanban. */
  onDragEnd?: () => void;
  /** true = este card está sendo arrastado agora. */
  isDragging?: boolean;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const day = date.toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const time = date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${day} às ${time}`;
}

/**
 * Card compacto da listagem: número, data/hora, status e as ações rápidas
 * "Veja mais" e "Próxima etapa". Itens, endereço, valores e as demais ações
 * ficam no OrderDetailsModal.
 *
 * No Kanban o card também é arrastável (HTML5 Drag and Drop — desktop). Em
 * telas touch, onde o arraste nativo não existe, as ações continuam sendo os
 * botões do card e o seletor de status do modal.
 */
export function OrderCard({
  order,
  shortNumber,
  onOpen,
  onAdvance,
  onAccept,
  isBusy = false,
  onDragStart,
  onDragEnd,
  isDragging = false,
}: OrderCardProps) {
  const meta = ORDER_STATUS_META[order.status];
  // Canal de atendimento (Delivery / Retirada / Mesa 01 / Balcão): além do
  // badge de origem, define o rótulo da etapa final e da ação de avançar.
  const channelMeta = orderChannelMeta(order);
  const statusLabel = orderStatusLabelForOrder(order);
  const isPending = order.status === "pendente";
  const isCancelled = order.status === "cancelado";
  // Próxima etapa pela ação do card: em pedidos de mesa o preparo conclui o
  // pedido direto (pula a etapa de entrega) — ver `nextOrderStatusForOrder`.
  const nextStatus = nextOrderStatusForOrder(order);
  const nextActionLabel = nextOrderActionLabelForOrder(order);
  // Pedido com atualização em andamento não pode ser arrastado (evita corrida).
  const isDraggable = Boolean(onDragStart) && !isBusy;
  const estimateWindow = parseEstimatedDeliveryWindow(
    order.estimated_delivery_time
  );
  const estimateLabel = estimateWindow
    ? formatEstimatedDeliveryWindowLabel(estimateWindow)
    : order.estimated_delivery_time;

  return (
    <article
      draggable={isDraggable}
      onDragStart={(event) => {
        if (!onDragStart) return;
        // Firefox só inicia o arraste quando algum dado é definido.
        event.dataTransfer.setData("text/plain", order.id);
        event.dataTransfer.effectAllowed = "move";
        onDragStart(order);
      }}
      onDragEnd={onDragEnd}
      title={isDraggable ? "Arraste para outra coluna" : undefined}
      className={`flex flex-col rounded-xl border p-3.5 shadow-sm transition ${
        isPending
          ? "border-amber-300 bg-amber-50"
          : isCancelled
            ? "border-red-200 bg-slate-50 opacity-80"
            : "border-slate-200 bg-white"
      } ${isDraggable ? "sm:cursor-grab sm:active:cursor-grabbing" : ""} ${
        isDragging ? "opacity-50 ring-2 ring-amber-400" : ""
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            {isDraggable && (
              <svg
                aria-hidden="true"
                className="hidden h-4 w-4 shrink-0 text-slate-400 sm:block"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path d="M7 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 6a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 6a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm9-12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 6a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 6a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z" />
              </svg>
            )}
            <p
              className={`whitespace-nowrap text-base font-black tracking-tight ${
                isPending ? "text-amber-600" : "text-slate-900"
              }`}
            >
              {shortNumber}
            </p>
          </div>
          <p className="mt-0.5 whitespace-nowrap text-[11px] font-medium text-slate-600">
            {formatDateTime(order.created_at)}
          </p>
          {/* Origem: a loja precisa saber de imediato se prepara entrega,
              retirada, mesa ou balcão. */}
          <p
            className={`mt-1 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ring-1 ${channelMeta.badgeClass}`}
          >
            <span aria-hidden="true">{channelMeta.icon}</span>
            {channelMeta.originLabel}
          </p>
          {estimateLabel && !isCancelled && order.status !== "finalizado" && (
            <p className="mt-1 text-[11px] font-bold text-amber-600">
              ⏱ Previsão: {estimateLabel}
            </p>
          )}
          {/*
           * Legado: pedidos do antigo PIX Online (webhook Asaas) ainda mostram o
           * estado do pagamento no card.
           */}
          {order.payment_method === "pix_online" && (
            <p
              className={`mt-1 text-[11px] font-bold ${
                order.payment_status === "pago"
                  ? "text-emerald-600"
                  : "text-amber-600"
              }`}
            >
              {order.payment_status === "pago"
                ? "✓ PIX pago"
                : "PIX aguardando pagamento"}
            </p>
          )}
          {/*
           * Pix Direto: o dinheiro cai na conta da loja, então quem confirma o
           * recebimento é ela — o card precisa lembrar de conferir o extrato.
           */}
          {order.payment_method === PIX_DIRECT_PAYMENT_METHOD && (
            <p
              className={`mt-1 text-[11px] font-bold ${
                order.payment_status === "pago"
                  ? "text-emerald-600"
                  : "text-emerald-700"
              }`}
            >
              {order.payment_status === "pago"
                ? "✓ Pix Direto confirmado"
                : "⚡ Pix Direto — conferir no banco"}
            </p>
          )}
          {order.payment_method === MEAL_VOUCHER_PAYMENT_METHOD && (
            <p className="mt-1 text-[11px] font-bold text-amber-700">
              💳 {mealVoucherPaymentLabel(order.meal_voucher)}
            </p>
          )}
          {/* Cartão na entrega: o entregador precisa saber qual cartão
              (crédito/débito) e bandeira conferir na maquininha. */}
          {order.payment_method === CARD_PAYMENT_METHOD && (
            <p className="mt-1 text-[11px] font-bold text-sky-700">
              💳{" "}
              {cardPaymentDetailLabel(order.card_type, order.card_brand) ||
                "Cartão na entrega"}
            </p>
          )}
          {/* Taxa de retorno no pagamento na entrega (migração 20261226000001):
              o card lembra o entregador do que precisa devolver à loja. */}
          {(order.requires_pos_terminal === true ||
            order.requires_cash_return === true) && (
            <p className="mt-1 text-[11px] font-bold text-amber-700">
              ↩️{" "}
              {returnInstructionLines({
                requiresPosTerminal: order.requires_pos_terminal === true,
                requiresCashReturn: order.requires_cash_return === true,
                changeFor: order.change_for,
              }).join(" · ")}
            </p>
          )}
          {/* Venda do PDV recebida em parcelas: parte do valor já entrou no
              caixa e falta receber o restante (retome no PDV → Pagamento
              parcial / dividir). */}
          {(order.payment_status ?? "").trim().toLowerCase() === "parcial" && (
            <p className="mt-1 text-[11px] font-bold text-amber-700">
              💰 Parcialmente pago — falta receber
            </p>
          )}
        </div>

        <span
          className={`inline-flex max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide ring-1 ${meta.badgeClass}`}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dotClass}`} />
          {statusLabel}
        </span>
      </div>

      {isPending && onAccept && (
        <button
          type="button"
          disabled={isBusy}
          aria-busy={isBusy}
          onClick={() => onAccept(order)}
          className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2.5 text-xs font-black uppercase tracking-wide text-white shadow-sm transition hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-400/50 disabled:cursor-not-allowed disabled:opacity-60"
          title="Aceitar o pedido e avisar o cliente no WhatsApp"
        >
          {isBusy ? "Aceitando…" : "Aceitar pedido"}
          {!isBusy && (
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.4}
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="m4.5 12.75 6 6 9-13.5"
              />
            </svg>
          )}
        </button>
      )}

      <button
        type="button"
        onClick={() => onOpen(order)}
        className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 transition hover:border-amber-300 hover:text-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-400/40"
      >
        Veja mais
        <svg
          aria-hidden="true"
          className="h-3.5 w-3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8.25 4.5 15.75 12l-7.5 7.5"
          />
        </svg>
      </button>

      {nextStatus && nextActionLabel && !(isPending && onAccept) && (
        <button
          type="button"
          disabled={isBusy}
          aria-busy={isBusy}
          onClick={() => onAdvance(order, nextStatus)}
          className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-yellow-400 px-3 py-2 text-xs font-black text-slate-950 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400/50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isBusy ? "Atualizando…" : `Próxima etapa: ${nextActionLabel}`}
          {!isBusy && (
            <svg
              aria-hidden="true"
              className="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.2}
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M13.5 4.5 21 12l-7.5 7.5M21 12H3"
              />
            </svg>
          )}
        </button>
      )}
    </article>
  );
}
