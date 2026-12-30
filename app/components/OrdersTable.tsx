"use client";

import { useState, type MouseEvent } from "react";
import { OrderReceiptPortal } from "@/app/components/OrderDetailsModal";
import { requestOrderPrint } from "@/lib/printClient";
import type { OrderStatus, PanelOrder } from "@/lib/types";
import {
  ORDER_STATUS_META,
  ORDER_STATUS_OPTIONS,
  orderChannelMeta,
  orderStatusLabelForChannel,
} from "@/lib/orderStatus";
import { STORE_TIME_ZONE } from "@/lib/openingHours";
import { countAsItems, normalizeProductUnit } from "@/lib/units";

interface OrdersTableProps {
  orders: PanelOrder[];
  /** Número curto exibido (#0001…) — derivado da posição/created_at. */
  shortNumbers: Map<string, string>;
  /** Abre o modal com os detalhes completos do pedido. */
  onOpenOrder: (order: PanelOrder) => void;
  /** Pedidos com atualização de status em andamento. */
  busyIds?: Set<string>;
  /**
   * Botão **Aceitar pedido** para as linhas pendentes: confirma o pedido e
   * dispara a mensagem de confirmação no WhatsApp do cliente.
   */
  onAcceptOrder?: (order: PanelOrder) => void;
  /**
   * Atualiza o status diretamente pela linha da lista. A lógica (aceite,
   * cancelamento com motivo, atualização otimista e reversão em erro) vem do
   * painel — a tabela apenas dispara a mesma rotina usada no Kanban/modal.
   */
  onUpdateOrderStatus?: (orderId: string, status: OrderStatus) => void;
  /** Nome do estabelecimento exibido no cupom térmico impresso pela linha. */
  establishmentName: string;
}

function formatBRL(value: number): string {
  return `R$ ${Number(value).toFixed(2).replace(".", ",")}`;
}

/** Horário do pedido no fuso da loja (o banco grava `created_at` em UTC). */
function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: STORE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function itemsLabel(order: PanelOrder): string {
  // Peso/volume conta como 1 item (nunca "3,5 itens").
  const count = order.items.reduce(
    (sum, item) =>
      sum + countAsItems(item.quantity, normalizeProductUnit(item.unit_type)),
    0
  );
  if (count === 0) return "—";
  return `${count} item${count > 1 ? "s" : ""}`;
}

/**
 * Visão em lista (tabela) dos pedidos do painel.
 *
 * Recebe a MESMA coleção filtrada por data usada pelo Kanban, garantindo que a
 * troca de dia no seletor atualize as duas visualizações de forma consistente.
 */
export function OrdersTable({
  orders,
  shortNumbers,
  onOpenOrder,
  busyIds,
  onAcceptOrder,
  onUpdateOrderStatus,
  establishmentName,
}: OrdersTableProps) {
  const [printTarget, setPrintTarget] = useState<{
    order: PanelOrder;
    shortNumber: string;
  } | null>(null);
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [printNotice, setPrintNotice] = useState<string | null>(null);

  /**
   * Tenta primeiro a fila ESC/POS (agente local). Se nenhum setor ESC/POS
   * estiver ativo (ou a API falhar), monta o cupom no portal oculto e aguarda
   * o próximo frame para chamar o `window.print()` — o mesmo fluxo térmico do
   * modal (`OrderReceiptPortal`). O `afterprint` desmonta o cupom assim que a
   * janela de impressão fecha.
   */
  const handlePrintOrder = async (
    event: MouseEvent<HTMLButtonElement>,
    order: PanelOrder,
    shortNumber: string
  ) => {
    event.stopPropagation();
    if (printingId) return;
    setPrintingId(order.id);
    setPrintNotice(null);
    try {
      const outcome = await requestOrderPrint({
        establishmentId: order.establishment_id,
        orderId: order.id,
        stationKey: "counter",
        jobType: "order",
      });
      if (outcome.queued > 0) {
        setPrintNotice(
          `Pedido ${shortNumber} enviado para a fila ESC/POS do agente local.`
        );
        return;
      }
      setPrintTarget({ order, shortNumber });
      window.addEventListener(
        "afterprint",
        () => setPrintTarget(null),
        { once: true }
      );
      window.setTimeout(() => window.print(), 200);
    } finally {
      setPrintingId(null);
    }
  };

  if (orders.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 sm:py-10">
        Nenhum pedido nesta data.
      </p>
    );
  }

  return (
    <>
      <div className="overflow-x-auto rounded-xl border border-slate-300">
      <table className="w-full min-w-[760px] text-left text-sm">
        <thead className="bg-slate-100 text-[11px] uppercase tracking-wider text-slate-600">
          <tr>
            <th scope="col" className="px-4 py-3 font-bold">
              Pedido
            </th>
            <th scope="col" className="px-4 py-3 font-bold">
              Cliente
            </th>
            <th scope="col" className="px-4 py-3 font-bold">
              Itens
            </th>
            <th scope="col" className="px-4 py-3 text-right font-bold">
              Total
            </th>
            <th scope="col" className="px-4 py-3 font-bold">
              Status
            </th>
            <th scope="col" className="px-4 py-3 font-bold">
              Previsão
            </th>
            <th scope="col" className="px-4 py-3 font-bold">
              Horário
            </th>
            <th scope="col" className="px-4 py-3 text-right font-bold">
              Ações
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {orders.map((order) => {
            const meta = ORDER_STATUS_META[order.status];
            // Origem do pedido (Delivery / Retirada / Mesa X / Balcão) e rótulo
            // do status adaptado ao canal (ver `lib/orderStatus`).
            const channelMeta = orderChannelMeta(order);
            const isBusy = busyIds?.has(order.id) ?? false;
            const shortNumber =
              shortNumbers.get(order.id) ?? `#${order.id.slice(0, 8)}`;

            return (
              <tr
                key={order.id}
                className={
                  order.status === "pendente"
                    ? "bg-yellow-400/5"
                    : "hover:bg-slate-100"
                }
              >
                <td className="whitespace-nowrap px-4 py-3 font-bold text-slate-900">
                  {shortNumber}
                  <span
                    className={`mt-1 flex w-fit items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ring-1 ${channelMeta.badgeClass}`}
                  >
                    <span aria-hidden="true">{channelMeta.icon}</span>
                    {channelMeta.originLabel}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <p className="font-medium text-slate-800">
                    {order.customer_name}
                  </p>
                  {order.customer_phone && (
                    <p className="text-xs tabular-nums text-slate-500">
                      {order.customer_phone}
                    </p>
                  )}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-700">
                  {itemsLabel(order)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-right font-bold tabular-nums text-amber-600">
                  {formatBRL(order.total)}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-1.5">
                    <div
                      className="relative inline-flex items-center"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none absolute left-2.5 h-1.5 w-1.5 rounded-full ${meta.dotClass}`}
                      />
                      <select
                        value={order.status}
                        onChange={(event) => {
                          event.stopPropagation();
                          const nextStatus = ORDER_STATUS_OPTIONS.find(
                            (status) => status === event.target.value
                          );
                          if (!nextStatus || nextStatus === order.status) return;
                          onUpdateOrderStatus?.(order.id, nextStatus);
                        }}
                        onClick={(event) => event.stopPropagation()}
                        onMouseDown={(event) => event.stopPropagation()}
                        disabled={isBusy || !onUpdateOrderStatus}
                        aria-label={`Alterar status do pedido ${shortNumber}`}
                        aria-busy={isBusy}
                        title={isBusy ? "Atualizando status…" : undefined}
                        className={`h-8 min-w-[9.5rem] cursor-pointer appearance-none rounded-full border-0 py-1 pl-6 pr-7 text-[10px] font-bold uppercase tracking-wider outline-none ring-1 transition focus:ring-2 focus:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-70 ${meta.badgeClass}`}
                      >
                        {ORDER_STATUS_OPTIONS.map((status) => (
                          <option
                            key={status}
                            value={status}
                            disabled={status === order.status}
                          >
                            {orderStatusLabelForChannel(
                              status,
                              channelMeta.channel
                            )}
                            {status === order.status ? " (atual)" : ""}
                          </option>
                        ))}
                      </select>
                      {isBusy ? (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute right-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent opacity-70"
                        />
                      ) : (
                        <svg
                          aria-hidden="true"
                          className="pointer-events-none absolute right-2 h-3 w-3 opacity-60"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={2.2}
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="m19.5 8.25-7.5 7.5-7.5-7.5"
                          />
                        </svg>
                      )}
                      {isBusy && (
                        <span role="status" className="sr-only">
                          Atualizando status do pedido {shortNumber}…
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={(event) =>
                        void handlePrintOrder(event, order, shortNumber)
                      }
                      onMouseDown={(event) => event.stopPropagation()}
                      disabled={printingId === order.id}
                      aria-label={`Imprimir pedido ${shortNumber}`}
                      title="Imprimir pedido"
                      className="inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2 text-[11px] font-semibold text-slate-700 transition hover:border-amber-300 hover:text-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-60"
                    >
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
                          d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0 1 10.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0 .229 2.523a1.125 1.125 0 0 1-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0 0 21 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 0 0-1.913-.247M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5Z"
                        />
                      </svg>
                      Imprimir
                    </button>
                  </div>
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-slate-700">
                  {order.estimated_delivery_time ?? "—"}
                </td>
                <td className="whitespace-nowrap px-4 py-3 tabular-nums text-slate-600">
                  {formatTime(order.created_at)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-right">
                  <div className="inline-flex items-center gap-2">
                    {order.status === "pendente" && onAcceptOrder && (
                      <button
                        type="button"
                        onClick={() => onAcceptOrder(order)}
                        disabled={busyIds?.has(order.id)}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-400/50 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {busyIds?.has(order.id) ? "Aceitando…" : "Aceitar"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenOrder(order)}
                      aria-label={`Abrir detalhes do pedido ${shortNumber}`}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-800 transition hover:border-amber-300 hover:text-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-400/40"
                    >
                      Detalhes
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>

      {printNotice && (
        <p role="status" className="mt-2 text-xs font-medium text-emerald-700">
          {printNotice}
        </p>
      )}

      {printTarget && (
        <OrderReceiptPortal
          order={printTarget.order}
          shortNumber={printTarget.shortNumber}
          establishmentName={establishmentName}
        />
      )}
    </>
  );
}
