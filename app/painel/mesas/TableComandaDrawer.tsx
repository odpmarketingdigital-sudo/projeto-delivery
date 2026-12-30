"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ORDER_STATUS_META } from "@/lib/orderStatus";
import {
  IN_STORE_PAYMENT_OPTIONS,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  computeServiceFee,
  normalizeServiceFeePercent,
  roundBillCurrency,
} from "@/lib/tableBillSplit";
import {
  normalizeOrderStatus,
  type RestaurantTable,
  type TableSession,
  type TableSessionOrder,
} from "@/lib/types";
import { formatQuantityLabel, normalizeProductUnit } from "@/lib/units";

/**
 * Gaveta da COMANDA de uma mesa (`/painel/mesas`).
 *
 * Mostra a sessão aberta vinda de `GET /api/tables/session` (pedidos em
 * produção — `pendente`, `preparando`, `entrega` — e os já entregues
 * `finalizado` desta sessão, que continuam na conta até o "Fechar conta"),
 * com:
 *
 * - **marcação de pagamento por pedido** (`PATCH /api/tables/orders`), o que
 *   permite dividir a conta — os totais separam o que já foi recebido do que
 *   falta receber;
 * - **cupom térmico** da comanda inteira (não fiscal), com seleção de bobina
 *   de 58 mm ou 80 mm. A impressão reaproveita o padrão de
 *   `app/components/OrderDetailsModal.tsx`: o cupom é renderizado num portal
 *   com a classe `thermal-print-root` e é o único conteúdo impresso
 *   (`app/globals.css`);
 * - **forma de pagamento** do salão (`IN_STORE_PAYMENT_OPTIONS`), escolhida no
 *   rodapé: vale para quitar cada pedido (conta dividida) e para o “Fechar
 *   conta”, que grava a forma recebida nos pedidos que ainda estavam pendentes;
 * - **“Fechar conta”**, que delega para `PUT /api/tables { action: "close" }`
 *   (quem finaliza os pedidos é a API).
 *
 * O componente é só de apresentação: busca e escrita ficam no pai, que mantém o
 * estado da mesa selecionada.
 */

/** Props da gaveta. */
export interface TableComandaDrawerProps {
  /** Mesa cuja comanda está aberta. */
  table: RestaurantTable;
  /** Sessão aberta (null enquanto carrega ou quando a busca falhou). */
  session: TableSession | null;
  /** Nome da loja — sai no cabeçalho do cupom. */
  establishmentName: string;
  /** Carregando a comanda. */
  isLoading: boolean;
  /** Erro da última busca da comanda. */
  error: string | null;
  /** Pedido com a marcação de pagamento em andamento (desabilita o botão). */
  busyOrderId: string | null;
  /** “Fechar conta” em andamento. */
  isClosingBill: boolean;
  /**
   * Aparelho no **modo garçom** (`lib/waiterMode.ts`): a gaveta esconde o
   * renomear mesa, que é cadastro do responsável pela loja.
   */
  canManageTable: boolean;
  /** Rascunho do nome da mesa (renomear direto da gaveta). */
  renameDraft: string;
  onRenameDraftChange: (value: string) => void;
  onRename: () => void;
  /**
   * Marca/desmarca um pedido como pago.
   *
   * `paymentMethod` é a forma escolhida no seletor da gaveta e só vale no
   * `mark_paid` — é o que permite **conta dividida**: cada pedido sai com a
   * forma com que foi recebido.
   */
  onTogglePayment: (
    order: TableSessionOrder,
    paymentMethod: InStorePaymentMethod
  ) => void;
  /**
   * “Fechar conta”: com saldo a receber abre o recebimento (o modal de
   * pagamento, que pré-seleciona `paymentMethod` e traz o switch opcional
   * “Cobrar taxa de garçom”); sem saldo libera a mesa direto
   * (`PUT /api/tables { action: "close" }`), gravando a forma recebida nos
   * pedidos que ainda estavam pendentes.
   */
  onCloseBill: (paymentMethod: InStorePaymentMethod) => void;
  /** Abre o recebimento parcial / divisão da comanda (por item, valor ou pessoa). */
  onOpenPayment: () => void;
  /** Abre o lançamento de pedido para esta mesa (adicionar itens à comanda). */
  onAddOrder: () => void;
  /** Recarrega a comanda. */
  onRefresh: () => void;
  onClose: () => void;
}

/** Formata valores em R$. */
function currency(value: number): string {
  return Number(value || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

/** Horário do lançamento (fuso do navegador do operador). */
function timeLabel(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Data e hora completas (cabeçalho do cupom). */
function dateTimeLabel(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Número curto do pedido (mesmo padrão do Kanban). */
function shortNumber(orderId: string): string {
  return `#${orderId.slice(0, 8)}`;
}

/** `true` quando o pedido já foi quitado na comanda. */
function isPaid(order: TableSessionOrder): boolean {
  return (order.payment_status ?? "").trim().toLowerCase() === "pago";
}

/**
 * Cupom não fiscal da comanda — conteúdo enviado à bobina térmica.
 *
 * Lista todos os pedidos da sessão (com itens, adicionais, sabores e
 * observações), o consumo total, o que já foi recebido e o que falta para
 * liberar a mesa. Quando a loja tem taxa de garçom configurada, imprime também
 * as linhas discretas da taxa OPCIONAL sobre o saldo em aberto ("Taxa de
 * serviço (X% - opcional)" e "Total c/ taxa (opcional)") — o cupom deixa claro
 * que a cobrança depende do operador no recebimento. As classes `thermal-receipt*`
 * definem largura e tipografia na impressão (`app/globals.css`).
 */
function TableComandaReceipt({
  table,
  session,
  establishmentName,
  paymentMethod,
}: {
  table: RestaurantTable;
  session: TableSession;
  establishmentName: string;
  /** Forma escolhida no caixa para receber o que ainda falta (dica do cupom). */
  paymentMethod: InStorePaymentMethod;
}) {
  const paidTotal = session.paid_total;
  const unpaidTotal = session.unpaid_total;
  // Taxa de garçom já recebida nos pagamentos parciais — fica FORA do consumo.
  const serviceFeeTotal = Number(session.service_fee_total) || 0;
  // Taxa de garçom OPCIONAL: o percentual vem da configuração da loja
  // (`establishments.service_fee_percent`, `0` = desativada). O cupom só SUGERE
  // a taxa sobre o saldo em aberto — mesma base que o modal de recebimento usa
  // ao calcular a taxa do valor recebido agora — e deixa explícito que ela é
  // opcional, porque só é cobrada se o operador ligar "Cobrar taxa de garçom"
  // no recebimento da mesa.
  const serviceFeePercent = normalizeServiceFeePercent(
    session.service_fee_percent
  );
  const serviceFeeSuggested = roundBillCurrency(
    computeServiceFee(unpaidTotal, serviceFeePercent)
  );
  // Sem saldo em aberto (ou taxa zerada no arredondamento) não há o que sugerir.
  const showOptionalServiceFee = serviceFeeSuggested > 0;
  const totalWithOptionalServiceFee = roundBillCurrency(
    unpaidTotal + serviceFeeSuggested
  );

  return (
    <div className="text-black">
      <div className="text-center">
        <p className="text-sm font-bold uppercase">{establishmentName || "—"}</p>
        <p className="text-[9pt]">COMANDA · CUPOM NÃO FISCAL</p>
        <p className="text-[10pt] font-bold uppercase">{table.label}</p>
      </div>
      <div className="my-1 border-t border-dashed border-black" />
      <p>Emitido: {dateTimeLabel(new Date().toISOString())}</p>
      {table.session_started_at && (
        <p>Abertura: {dateTimeLabel(table.session_started_at)}</p>
      )}
      <p>
        {session.open_orders} pedido(s) · consumo {currency(session.open_total)}
      </p>
      <div className="my-1 border-t border-dashed border-black" />

      {session.orders.map((order, index) => {
        const status = normalizeOrderStatus(order.status) ?? "pendente";
        const payment = paymentMethodLabel(order.payment_method);
        return (
          <div key={order.id} className="mb-1">
            <div className="flex justify-between gap-2 font-bold">
              <span>
                {index + 1}. {shortNumber(order.id)}
              </span>
              <span>{timeLabel(order.created_at)}</span>
            </div>
            <p className="text-[9pt]">
              {ORDER_STATUS_META[status].label} ·{" "}
              {isPaid(order) ? "PAGO" : "A RECEBER"}
              {payment ? ` · ${payment}` : ""}
            </p>
            {order.customer_name && (
              <p className="text-[9pt]">Cliente: {order.customer_name}</p>
            )}
            {(order.items ?? []).map((item, itemIndex) => (
              <div
                key={`${item.product_id ?? item.name}-${itemIndex}`}
                className="mt-0.5"
              >
                <div className="flex justify-between gap-2">
                  <span>
                    {formatQuantityLabel(
                      Number(item.quantity) || 0,
                      normalizeProductUnit(item.unit_type)
                    )}{" "}
                    {item.name}
                  </span>
                  <span>{currency(item.line_total)}</span>
                </div>
                {item.addons?.map((addon, addonIndex) => (
                  <div
                    key={`${addon.id}-${addonIndex}`}
                    className="flex justify-between gap-2 pl-2 text-[9pt]"
                  >
                    <span>+ {addon.name}</span>
                    <span>{currency(addon.price)}</span>
                  </div>
                ))}
                {item.notes && (
                  <p className="whitespace-pre-wrap pl-2 text-[9pt]">
                    Obs: {item.notes}
                  </p>
                )}
              </div>
            ))}
            {order.notes && (
              <p className="whitespace-pre-wrap text-[9pt]">
                Obs. geral: {order.notes}
              </p>
            )}
            <div className="flex justify-between gap-2 text-[9pt] font-bold">
              <span>Pedido</span>
              <span>{currency(Number(order.total) || 0)}</span>
            </div>
            <div className="my-1 border-t border-dashed border-black" />
          </div>
        );
      })}

      <div className="flex justify-between">
        <span>Consumo</span>
        <span>{currency(session.open_total)}</span>
      </div>
      <div className="flex justify-between">
        <span>Recebido</span>
        <span>{currency(paidTotal)}</span>
      </div>
      {serviceFeeTotal > 0 && (
        <div className="flex justify-between text-[9pt]">
          <span>Taxa de serviço recebida (opcional)</span>
          <span>{currency(serviceFeeTotal)}</span>
        </div>
      )}
      <div className="mt-1 flex justify-between border-t border-black pt-1 text-sm font-bold">
        <span>FALTA RECEBER</span>
        <span>{currency(unpaidTotal)}</span>
      </div>
      {showOptionalServiceFee && (
        <>
          <div className="flex justify-between text-[9pt]">
            <span>Taxa de serviço ({serviceFeePercent}% - opcional)</span>
            <span>{currency(serviceFeeSuggested)}</span>
          </div>
          <div className="flex justify-between text-[9pt]">
            <span>Total c/ taxa (opcional)</span>
            <span>{currency(totalWithOptionalServiceFee)}</span>
          </div>
        </>
      )}
      {unpaidTotal > 0 && (
        <p className="text-[9pt]">
          Receber em: {paymentMethodLabel(paymentMethod)}
        </p>
      )}
      <div className="my-1 border-t border-dashed border-black" />
      <p className="text-center">Obrigado pela preferência!</p>
    </div>
  );
}


export function TableComandaDrawer({
  table,
  session,
  establishmentName,
  isLoading,
  error,
  busyOrderId,
  isClosingBill,
  canManageTable,
  renameDraft,
  onRenameDraftChange,
  onRename,
  onTogglePayment,
  onCloseBill,
  onOpenPayment,
  onAddOrder,
  onRefresh,
  onClose,
}: TableComandaDrawerProps) {
  // Bobina escolhida para o cupom (mesma convenção do modal de pedidos).
  const [printWidth, setPrintWidth] = useState<"58" | "80">("80");

  // Forma de pagamento do salão: vale tanto para quitar um pedido individual
  // (conta dividida) quanto para fechar a conta inteira.
  const [paymentMethod, setPaymentMethod] =
    useState<InStorePaymentMethod>("dinheiro");

  // Esc fecha a gaveta; o fundo não rola enquanto ela está aberta.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Com o lançamento de pedido aberto por cima, o Esc pertence a ele.
      if (document.getElementById("in-store-order-dialog")) return;
      onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  const orders = useMemo(() => session?.orders ?? [], [session]);
  const paidCount = useMemo(() => orders.filter(isPaid).length, [orders]);
  const paidTotal = Number(session?.paid_total) || 0;
  const unpaidTotal = Number(session?.unpaid_total) || 0;
  const canRename =
    renameDraft.trim().length > 0 && renameDraft.trim() !== table.label;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="comanda-title"
        className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2
              id="comanda-title"
              className="flex items-center gap-2 text-sm font-bold text-slate-900"
            >
              <span aria-hidden="true">🧾</span>
              <span className="truncate">Comanda · {table.label}</span>
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {orders.length > 0
                ? `${orders.length} pedido(s) na comanda · ${paidCount} pago(s)`
                : "Sem consumo aberto no momento."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar comanda"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {/* Renomear mesa é cadastro: escondido no modo garçom. */}
          {canManageTable && (
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="comanda-rename"
                  className="text-[11px] font-semibold uppercase tracking-wider text-slate-500"
                >
                  Nome da mesa
                </label>
                <input
                  id="comanda-rename"
                  type="text"
                  value={renameDraft}
                  onChange={(event) => onRenameDraftChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canRename) onRename();
                  }}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-amber-500"
                />
              </div>
              <button
                type="button"
                onClick={onRename}
                disabled={!canRename}
                className="h-9 shrink-0 rounded-lg border border-slate-300 px-3 text-xs font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Salvar nome
              </button>
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
            >
              {error}
            </p>
          )}

          {table.status === "fechando" && (
            <p className="mt-3 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-700">
              Conta pedida — receba o pagamento e feche a mesa.
            </p>
          )}

          <div className="mt-3">
            {isLoading ? (
              <p className="text-sm text-slate-600">Carregando comanda…</p>
            ) : orders.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 px-3 py-8 text-center text-sm text-slate-500">
                Nenhum pedido nesta comanda. Use “Lançar pedido” para iniciar a
                conta da mesa.
              </p>
            ) : (
              <ul className="space-y-2">

                {orders.map((order) => {
                  const status = normalizeOrderStatus(order.status) ?? "pendente";
                  const paid = isPaid(order);
                  const payment = paymentMethodLabel(order.payment_method);
                  const isBusy = busyOrderId === order.id;
                  const items = order.items ?? [];
                  return (
                    <li
                      key={order.id}
                      className={`rounded-xl border px-3 py-2 ${
                        paid
                          ? "border-emerald-200 bg-emerald-50/40"
                          : "border-slate-200"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-900">
                            {timeLabel(order.created_at)} ·{" "}
                            {ORDER_STATUS_META[status].label}
                          </p>
                          <p className="mt-0.5 truncate text-[11px] text-slate-500">
                            {shortNumber(order.id)} ·{" "}
                            {order.customer_name ?? "Sem nome"}
                            {payment ? ` · ${payment}` : ""}
                          </p>
                        </div>
                        <span className="shrink-0 text-sm font-bold tabular-nums text-slate-900">
                          {currency(Number(order.total) || 0)}
                        </span>
                      </div>

                      <ul className="mt-1.5 space-y-0.5">
                        {items.map((item, index) => (
                          <li
                            key={`${item.product_id ?? item.name}-${index}`}
                            className="flex items-start justify-between gap-2 text-[11px] text-slate-600"
                          >
                            <span className="min-w-0">
                              {formatQuantityLabel(
                                Number(item.quantity) || 0,
                                normalizeProductUnit(item.unit_type)
                              )}{" "}
                              {item.name}
                              {item.notes && (
                                <span className="block pl-3 text-[10px] text-slate-400">
                                  Obs: {item.notes}
                                </span>
                              )}
                            </span>
                            <span className="shrink-0 tabular-nums">
                              {currency(item.line_total)}
                            </span>
                          </li>
                        ))}
                        {items.length === 0 && (
                          <li className="text-[11px] text-slate-400">
                            Sem itens detalhados
                          </li>
                        )}
                      </ul>

                      <div className="mt-2 flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            paid
                              ? "bg-emerald-100 text-emerald-700"
                              : "bg-amber-100 text-amber-700"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 rounded-full ${
                              paid ? "bg-emerald-500" : "bg-amber-500"
                            }`}
                          />
                          {paid ? "Pago" : "A receber"}
                        </span>
                        <button
                          type="button"
                          onClick={() => onTogglePayment(order, paymentMethod)}
                          disabled={isBusy}
                          title={
                            paid
                              ? "Devolve o pedido para \"a receber\"."
                              : `Quita este pedido em ${paymentMethodLabel(paymentMethod)}.`
                          }
                          className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                            paid
                              ? "border-slate-300 text-slate-700 hover:bg-slate-100"
                              : "border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                          }`}
                        >
                          {isBusy
                            ? "Salvando…"
                            : paid
                              ? "Desmarcar pagamento"
                              : "Marcar pago"}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
        <footer className="shrink-0 border-t border-slate-200 px-4 py-3">
          <dl className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-slate-200 px-2 py-1.5">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Consumo
              </dt>
              <dd className="text-sm font-bold tabular-nums text-slate-900">
                {currency(Number(session?.open_total) || 0)}
              </dd>
            </div>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-1.5">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
                Recebido
              </dt>
              <dd className="text-sm font-bold tabular-nums text-emerald-700">
                {currency(paidTotal)}
              </dd>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-2 py-1.5">
              <dt className="text-[10px] font-semibold uppercase tracking-wider text-amber-700">
                A receber
              </dt>
              <dd className="text-sm font-bold tabular-nums text-amber-700">
                {currency(unpaidTotal)}
              </dd>
            </div>
          </dl>

          {/* Forma de pagamento recebida no salão: vale para quitar um pedido
              individual e para o "Fechar conta" (grava nos pendentes). */}
          <div className="mt-3">
            <span
              id="comanda-payment-label"
              className="text-[10px] font-bold uppercase tracking-wider text-slate-500"
            >
              Forma de pagamento
            </span>
            <div
              role="group"
              aria-labelledby="comanda-payment-label"
              className="mt-1 flex flex-wrap gap-1.5"
            >
              {IN_STORE_PAYMENT_OPTIONS.map((option) => {
                const isActive = paymentMethod === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setPaymentMethod(option.value)}
                    aria-pressed={isActive}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                      isActive
                        ? "border-amber-400 bg-yellow-400 text-slate-950"
                        : "border-slate-300 text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span
              id="comanda-print-width-label"
              className="text-[10px] font-bold uppercase tracking-wider text-slate-500"
            >
              Bobina
            </span>
            <div
              role="group"
              aria-labelledby="comanda-print-width-label"
              className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5"
            >
              {(["58", "80"] as const).map((width) => {
                const isActive = printWidth === width;
                return (
                  <button
                    key={width}
                    type="button"
                    onClick={() => setPrintWidth(width)}
                    aria-pressed={isActive}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                      isActive
                        ? "bg-yellow-400 text-slate-950"
                        : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {width} mm
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => window.print()}
              disabled={orders.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-2.5 py-1.5 text-[11px] font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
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
                  d="M6.34 18h11.32M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.055 48.055 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659m10.5 0a48.041 48.041 0 0 0-1.913.247M21 9.456v6.294A2.25 2.25 0 0 1 18.75 18h-1.091M18 10.5h.008v.008H18V10.5Z"
                />
              </svg>
              Imprimir comanda
            </button>
          </div>

          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isLoading ? "Atualizando…" : "Atualizar"}
            </button>
            <button
              type="button"
              onClick={onAddOrder}
              className="rounded-lg bg-yellow-400 px-3 py-2 text-xs font-bold text-slate-950 transition hover:bg-yellow-300"
            >
              + Lançar pedido
            </button>
            <button
              type="button"
              onClick={onOpenPayment}
              disabled={orders.length === 0}
              title="Receber parte da conta, por item, valor livre ou dividir por pessoa."
              className="ml-auto rounded-lg border border-violet-300 px-3 py-2 text-xs font-semibold text-violet-700 transition hover:bg-violet-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Receber / dividir
            </button>
            <button
              type="button"
              onClick={() => onCloseBill(paymentMethod)}
              disabled={orders.length === 0 || isClosingBill}
              title={`Recebe o que falta em ${paymentMethodLabel(paymentMethod)} (com opção de taxa de garçom) e libera a mesa.`}
              className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isClosingBill ? "Fechando…" : "Fechar conta"}
            </button>
          </div>
        </footer>
      </div>

      {/* Cupom: renderizado num portal — é o único conteúdo impresso. */}
      {session &&
        orders.length > 0 &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="thermal-print-root">
            <div className={`thermal-receipt thermal-receipt--${printWidth}`}>
              <TableComandaReceipt
                table={table}
                session={session}
                establishmentName={establishmentName}
                paymentMethod={paymentMethod}
              />
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

