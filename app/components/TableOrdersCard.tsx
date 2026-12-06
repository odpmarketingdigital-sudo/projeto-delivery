"use client";

import { useState } from "react";
import { STORE_TIME_ZONE } from "@/lib/openingHours";
import type { OrderStatus, PublicTableOrder } from "@/lib/types";

interface TableOrdersCardProps {
  /** Rótulo da mesa (ex.: "Mesa 04") — usado no título do resumo. */
  tableLabel: string;
  /** Pedidos da sessão, em ordem de lançamento. */
  orders: PublicTableOrder[];
  /** Consumo acumulado da sessão em R$. */
  total: number;
  /** Quantidade de pedidos na comanda (cabeçalho do resumo). */
  ordersCount: number;
  isLoading: boolean;
  error: string | null;
  /** Reconsulta o resumo (`GET /api/tables/public/orders`). */
  onRefresh: () => void;
  /** Aviso de sucesso exibido após enviar um pedido pela sacola. */
  notice?: string | null;
}

const formatBRL = (value: number) =>
  `R$ ${value.toFixed(2).replace(".", ",")}`;

/**
 * Vocabulário do cliente na mesa: `entrega` aqui significa "saiu para a mesa"
 * e `finalizado` é o item já servido. `cancelado` raramente aparece (o resumo
 * filtra), mas fica mapeado para nunca exibir um chip sem estilo.
 */
const STATUS_META: Record<
  OrderStatus,
  { label: string; emoji: string; className: string }
> = {
  pendente: {
    label: "Recebido",
    emoji: "⏳",
    className:
      "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  },
  preparando: {
    label: "Em preparo",
    emoji: "🍳",
    className:
      "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  },
  entrega: {
    label: "A caminho da mesa",
    emoji: "🛎️",
    className:
      "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300",
  },
  finalizado: {
    label: "Servido",
    emoji: "✅",
    className:
      "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  },
  cancelado: {
    label: "Cancelado",
    emoji: "✕",
    className:
      "border-gray-200 bg-gray-100 text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300",
  },
};

/** Horário do lançamento no fuso da loja (ex.: "19:42"). */
function formatOrderTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: STORE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/**
 * Resumo SOMENTE LEITURA do que já foi pedido na mesa (QR Code do salão).
 *
 * O cliente vê a comanda da sessão (pedidos recebidos, em preparo e servidos),
 * os itens de cada rodada e o consumo acumulado — sem endereço, pagamento ou
 * qualquer ação de edição. Novos itens entram pela sacola do cardápio.
 *
 * O resumo começa recolhido (uma linha com quantidade + total) para não empurrar
 * o cardápio; o detalhe abre no botão do cabeçalho.
 */
export function TableOrdersCard({
  tableLabel,
  orders,
  total,
  ordersCount,
  isLoading,
  error,
  onRefresh,
  notice = null,
}: TableOrdersCardProps) {
  const [isOpen, setIsOpen] = useState(false);
  const listId = "table-orders-list";

  const inProgressCount = orders.filter(
    (order) => order.status !== "finalizado"
  ).length;

  const summaryLine = isLoading
    ? "Carregando seu consumo..."
    : ordersCount === 0
      ? "Nenhum pedido enviado ainda."
      : `${ordersCount} ${ordersCount === 1 ? "pedido" : "pedidos"} · ${formatBRL(
          total
        )}${inProgressCount > 0 ? ` · ${inProgressCount} em andamento` : ""}`;

  return (
    <article
      aria-labelledby="table-orders-title"
      className="rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-gray-800 dark:bg-gray-900"
    >
      <header className="flex items-start justify-between gap-2 px-4 py-3">
        <div className="min-w-0">
          <p
            id="table-orders-title"
            className="flex items-center gap-1.5 text-sm font-bold text-gray-900 dark:text-white"
          >
            <span aria-hidden="true">🧾</span>
            Pedidos da {tableLabel}
          </p>
          <p
            aria-live="polite"
            className="mt-0.5 text-xs leading-relaxed text-gray-500 dark:text-gray-400"
          >
            {summaryLine}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            aria-label="Atualizar pedidos da mesa"
            title="Atualizar"
            className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 transition hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white dark:focus:ring-yellow-400"
          >
            <svg
              aria-hidden="true"
              className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              viewBox="0 0 24 24"
            >
              <path d="M20 11a8 8 0 1 0-2.3 5.7" />
              <path d="M20 5v6h-6" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => setIsOpen((open) => !open)}
            aria-expanded={isOpen}
            aria-controls={listId}
            aria-label={
              isOpen
                ? "Recolher os pedidos da mesa"
                : "Ver os itens já pedidos na mesa"
            }
            className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 transition hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-white dark:focus:ring-yellow-400"
          >
            <svg
              aria-hidden="true"
              className={`h-4 w-4 transition-transform ${
                isOpen ? "rotate-180" : ""
              }`}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              viewBox="0 0 24 24"
            >
              <path d="m19.5 8.25-7.5 7.5-7.5-7.5" />
            </svg>
          </button>
        </div>
      </header>
      {/* Avisos ficam sempre visíveis, mesmo com o resumo recolhido. */}
      {notice && (
        <p
          role="status"
          className="mx-4 mb-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold leading-relaxed text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
        >
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="mx-4 mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
        >
          {error}
        </p>
      )}
      {isOpen && (
        <div className="border-t border-gray-100 px-4 pb-4 pt-3 dark:border-gray-800">
          {ordersCount === 0 ? (
            <p className="rounded-xl border border-dashed border-gray-300 px-3 py-4 text-center text-xs leading-relaxed text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {isLoading
                ? "Carregando os pedidos da mesa..."
                : "Você ainda não pediu nada nesta mesa. Escolha os itens no cardápio e toque em “Fazer pedido” na sacola."}
            </p>
          ) : (
            <ol id={listId} className="space-y-2.5">
              {orders.map((order) => {
                const meta = STATUS_META[order.status];
                return (
                  <li
                    key={order.id}
                    className="rounded-xl border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700 dark:bg-gray-800/40"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                        Pedido {formatOrderTime(order.created_at)}
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${meta.className}`}
                      >
                        <span aria-hidden="true">{meta.emoji}</span>
                        {meta.label}
                      </span>
                    </div>

                    <ul className="mt-1.5 space-y-1.5">
                      {order.items.map((item, index) => (
                        <li
                          key={`${order.id}-${index}`}
                          className="flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-semibold leading-tight text-gray-900 dark:text-white">
                              {item.quantity}× {item.name}
                            </p>
                            {item.addons.length > 0 && (
                              <p className="mt-0.5 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
                                {item.addons.join(" · ")}
                              </p>
                            )}
                            {item.notes && (
                              <p className="mt-0.5 text-[11px] italic text-gray-400">
                                Obs.: {item.notes}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 text-xs font-semibold tabular-nums text-gray-700 dark:text-gray-200">
                            {formatBRL(item.line_total)}
                          </span>
                        </li>
                      ))}
                      {order.items.length === 0 && (
                        <li className="text-[11px] text-gray-500 dark:text-gray-400">
                          Itens deste pedido indisponíveis no resumo.
                        </li>
                      )}
                    </ul>

                    <p className="mt-2 border-t border-gray-200 pt-1.5 text-right text-xs font-bold tabular-nums text-gray-900 dark:border-gray-700 dark:text-white">
                      Total {formatBRL(order.total)}
                    </p>
                  </li>
                );
              })}
            </ol>
          )}

          {ordersCount > 0 && (
            <p className="mt-3 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
              Consumo da mesa:{" "}
              <span className="font-bold text-gray-900 dark:text-white">
                {formatBRL(total)}
              </span>
              . Este resumo é só para acompanhar — o pagamento é acertado na
              comanda, com o atendente.
            </p>
          )}
        </div>
      )}
    </article>
  );
}
