"use client";

import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  IN_STORE_PAYMENT_OPTIONS,
  inStoreCardType,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  formatPdvCurrency,
  parsePdvMoneyInput,
  PDV_CARD_BRAND_NONE,
  PDV_CARD_BRAND_OPTIONS,
  PDV_CARD_BRAND_OTHER,
  resolvePdvCardBrand,
} from "@/lib/pdv";
import {
  buildBillItems,
  buildItemPayments,
  computeBillCharge,
  isOrderPaid,
  nextPeopleAfterPartial,
  roundBillCurrency,
  type TableBillItem,
  type TablePaymentMode,
} from "@/lib/tableBillSplit";
import type { RestaurantTable, TableSessionOrder } from "@/lib/types";

/**
 * Recebimento da comanda de mesa com pagamento total, por item (inclusive
 * quantidade), valor livre e divisão por pessoa. Compartilhado entre o modal
 * "Mesas em aberto" do PDV e a gaveta da comanda (`/painel/mesas`).
 */

export interface TablePaymentModalProps {
  table: RestaurantTable;
  orders: TableSessionOrder[];
  openTotal: number;
  paidTotal: number;
  itemPayments: Array<{
    order_id: string;
    item_index: number | null;
    quantity: number;
    amount: number;
  }>;
  establishmentName: string;
  onClose: () => void;
  /** Chamado após cada pagamento aceito pelo servidor. */
  onPaid: (message: string, settled: boolean) => void | Promise<void>;
  /** `true` desabilita o fechamento (ex.: enquanto o pai atualiza). */
  busy?: boolean;
}

const MODE_LABELS: Array<{ value: TablePaymentMode; label: string }> = [
  { value: "total", label: "Total" },
  { value: "items", label: "Por item" },
  { value: "amount", label: "Valor" },
  { value: "people", label: "Dividir" },
];

export function TablePaymentModal({
  table,
  orders,
  openTotal,
  paidTotal,
  itemPayments,
  establishmentName,
  onClose,
  onPaid,
  busy = false,
}: TablePaymentModalProps) {
  const [mode, setMode] = useState<TablePaymentMode>("total");
  const [method, setMethod] = useState<InStorePaymentMethod>("dinheiro");
  const [customAmount, setCustomAmount] = useState("");
  const [people, setPeople] = useState(2);
  const [selectedQuantities, setSelectedQuantities] = useState<
    Record<string, number>
  >({});
  const [cashReceived, setCashReceived] = useState("");
  const [cardBrandOption, setCardBrandOption] = useState(PDV_CARD_BRAND_NONE);
  const [cardBrandCustom, setCardBrandCustom] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<{
    paid: number;
    remaining: number;
    method: InStorePaymentMethod;
    change: number | null;
  } | null>(null);

  const unpaidTotal = roundBillCurrency(Math.max(0, openTotal - paidTotal));

  // Itens cobráveis: pedidos pagos e quantidades já Recebidas ficam de fora.
  const billItems = useMemo<TableBillItem[]>(() => {
    const base = buildBillItems(orders);
    return base.map((item) => {
      const alreadyQty = itemPayments
        .filter(
          (row) =>
            row.order_id === item.orderId &&
            row.item_index === item.index &&
            row.quantity > 0
        )
        .reduce((sum, row) => sum + row.quantity, 0);
      const remaining = Math.max(0, item.quantity - alreadyQty);
      return { ...item, remaining, paid: remaining <= 0 };
    });
  }, [orders, itemPayments]);

  const charge = computeBillCharge({
    mode,
    unpaidTotal,
    people,
    customAmount: parsePdvMoneyInput(customAmount),
    selectedQuantities,
    items: billItems,
  });

  const itemPayload = useMemo(
    () => buildItemPayments(selectedQuantities, billItems),
    [selectedQuantities, billItems]
  );

  const isCash = method === "dinheiro";
  const isCard = inStoreCardType(method) !== null;
  const cardBrand = isCard
    ? resolvePdvCardBrand(cardBrandOption, cardBrandCustom)
    : null;
  const cashValue = parsePdvMoneyInput(cashReceived);
  const change = isCash && cashValue > charge ? roundBillCurrency(cashValue - charge) : 0;

  const overBalance = charge > unpaidTotal + 0.005;
  const disabled = busy || isSubmitting || charge <= 0 || unpaidTotal <= 0 || overBalance;

  async function handleSubmit() {
    setError(null);
    if (charge <= 0) {
      setError("Informe um valor maior que zero.");
      return;
    }
    if (overBalance) {
      setError(
        `O valor selecionado (${formatPdvCurrency(charge)}) excede o saldo restante (${formatPdvCurrency(unpaidTotal)}).`
      );
      return;
    }
    if (isCash && cashValue > 0 && cashValue < charge - 0.005) {
      setError("O dinheiro entregue é menor que o valor a receber.");
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/tables/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          table_id: table.id,
          payment_method: method,
          amount: charge,
          ...(isCash && cashValue > 0 ? { cash_received: cashValue } : {}),
          ...(cardBrand ? { card_brand: cardBrand } : {}),
          ...(mode === "items" && itemPayload.length > 0
            ? { items: itemPayload }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        paid_now?: number;
        remaining_total?: number;
        settled?: boolean;
        change?: number | null;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao registrar o pagamento.");
      }
      const paidNow = roundBillCurrency(Number(data.paid_now) || charge);
      const remaining = roundBillCurrency(Number(data.remaining_total) || 0);
      const settled = Boolean(data.settled);
      setLastReceipt({
        paid: paidNow,
        remaining,
        method,
        change: data.change ?? (change > 0 ? change : null),
      });
      setSelectedQuantities({});
      setCustomAmount("");
      setCashReceived("");
      // No modo "Dividir", quem pagou a cota sai da divisão: o restante passa a
      // ser cobrado das pessoas que ainda faltam (2 → 1) em vez de ser dividido
      // novamente pelo número original de pessoas.
      if (mode === "people" && !settled) {
        setPeople((prev) => nextPeopleAfterPartial(prev, remaining));
      }
      await onPaid(
        settled
          ? `${table.label} quitada · ${formatPdvCurrency(paidNow)} em ${paymentMethodLabel(method)}.`
          : `${formatPdvCurrency(paidNow)} recebido · restam ${formatPdvCurrency(remaining)}.`,
        settled
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSubmitting(false);
    }
  }

  const paidOrders = orders.filter(isOrderPaid).length;
  const pendingOrders = orders.length - paidOrders;

  function toggleItem(item: TableBillItem, delta: number) {
    const key = `${item.orderId}:${item.index}`;
    setSelectedQuantities((prev) => {
      const current = prev[key] ?? 0;
      const next = Math.max(0, Math.min(item.remaining, current + delta));
      return { ...prev, [key]: next };
    });
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
        <div className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
          <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Receber {table.label}
              </h2>
              <p className="text-xs text-slate-500">
                {pendingOrders} pedido(s) em aberto · {paidOrders} pago(s)
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            >
              Fechar
            </button>
          </header>

          <div className="flex-1 overflow-y-auto px-5 py-4">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-slate-500">Total</p>
                <p className="text-sm font-bold tabular-nums text-slate-900">
                  {formatPdvCurrency(openTotal)}
                </p>
              </div>
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-emerald-700">Já pago</p>
                <p className="text-sm font-bold tabular-nums text-emerald-700">
                  {formatPdvCurrency(paidTotal)}
                </p>
              </div>
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-amber-700">Restante</p>
                <p className="text-sm font-bold tabular-nums text-amber-700">
                  {formatPdvCurrency(unpaidTotal)}
                </p>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-4 gap-1 rounded-xl bg-slate-100 p-1">
              {MODE_LABELS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setMode(option.value)}
                  className={`rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
                    mode === option.value
                      ? "bg-white text-slate-900 shadow"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            {mode === "items" && (
              <div className="mt-3 space-y-2">
                {billItems.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Nenhum item pendente nesta comanda.
                  </p>
                ) : (
                  billItems.map((item) => {
                    const key = `${item.orderId}:${item.index}`;
                    const qty = selectedQuantities[key] ?? 0;
                    return (
                      <div
                        key={key}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
                          item.paid
                            ? "border-emerald-200 bg-emerald-50 opacity-70"
                            : "border-slate-200"
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-slate-800">
                            {item.quantity}x {item.name}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            {item.orderLabel} ·{" "}
                            {item.paid
                              ? "pago"
                              : `${item.remaining} restante(s) · ${formatPdvCurrency(
                                  item.unitPrice
                                )}`}
                          </p>
                        </div>
                        {!item.paid && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => toggleItem(item, -1)}
                              disabled={qty <= 0}
                              className="h-7 w-7 rounded-lg border border-slate-300 text-sm font-bold text-slate-600 disabled:opacity-40"
                            >
                              −
                            </button>
                            <span className="w-6 text-center text-sm font-bold tabular-nums">
                              {qty}
                            </span>
                            <button
                              type="button"
                              onClick={() => toggleItem(item, 1)}
                              disabled={qty >= item.remaining}
                              className="h-7 w-7 rounded-lg border border-slate-300 text-sm font-bold text-slate-600 disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {mode === "amount" && (
              <div className="mt-3">
                <label className="mb-1 block text-xs font-semibold uppercase text-slate-500">
                  Valor a receber (R$)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={customAmount}
                  onChange={(event) => setCustomAmount(event.target.value)}
                  placeholder="0,00"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-right text-sm outline-none focus:border-amber-500"
                />
              </div>
            )}

            {mode === "people" && (
              <div className="mt-3 flex items-center gap-3">
                <label className="text-xs font-semibold uppercase text-slate-500">
                  Pessoas
                </label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={people}
                  onChange={(event) =>
                    setPeople(
                      Math.max(1, Math.min(50, Number(event.target.value) || 1))
                    )
                  }
                  className="w-20 rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-amber-500"
                />
                <p className="text-xs text-slate-500">
                  {people <= 1 ? (
                    <>
                      Restante {formatPdvCurrency(unpaidTotal)} para 1 pessoa
                      (valor integral).
                    </>
                  ) : (
                    <>
                      Restante {formatPdvCurrency(unpaidTotal)} para {people}{" "}
                      pessoas · cota de {formatPdvCurrency(charge)} cada.
                    </>
                  )}
                </p>
              </div>
            )}

            {overBalance && (
              <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                A seleção passa do saldo restante ({formatPdvCurrency(unpaidTotal)}).
              </p>
            )}

            <div className="mt-4">
              <label className="mb-1 block text-xs font-semibold uppercase text-slate-500">
                Forma de pagamento
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {IN_STORE_PAYMENT_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setMethod(option.value)}
                    className={`rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                      method === option.value
                        ? "border-amber-400 bg-amber-50 text-amber-800"
                        : "border-slate-200 text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {isCard && (
              <div className="mt-3">
                <label className="mb-1 block text-xs font-semibold uppercase text-slate-500">
                  Bandeira (opcional)
                </label>
                <select
                  value={cardBrandOption}
                  onChange={(event) => setCardBrandOption(event.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-amber-500"
                >
                  <option value={PDV_CARD_BRAND_NONE}>Não informar</option>
                  {PDV_CARD_BRAND_OPTIONS.map((brand) => (
                    <option key={brand} value={brand}>
                      {brand}
                    </option>
                  ))}
                  <option value={PDV_CARD_BRAND_OTHER}>Outra…</option>
                </select>
                {cardBrandOption === PDV_CARD_BRAND_OTHER && (
                  <input
                    type="text"
                    value={cardBrandCustom}
                    onChange={(event) => setCardBrandCustom(event.target.value)}
                    placeholder="Nome da bandeira"
                    className="mt-2 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-amber-500"
                  />
                )}
              </div>
            )}

            {isCash && (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase text-slate-500">
                    Dinheiro entregue (opcional)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={cashReceived}
                    onChange={(event) => setCashReceived(event.target.value)}
                    placeholder="0,00"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-right text-sm outline-none focus:border-amber-500"
                  />
                </div>
                <div className="rounded-xl bg-slate-50 p-2 text-right">
                  <p className="text-[11px] font-semibold uppercase text-slate-500">
                    Troco
                  </p>
                  <p className="text-sm font-bold tabular-nums text-slate-800">
                    {formatPdvCurrency(change)}
                  </p>
                </div>
              </div>
            )}

            {error && (
              <p
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600"
              >
                {error}
              </p>
            )}
          </div>

          <footer className="border-t border-slate-200 px-5 py-3">
            <div className="mb-2 flex items-center justify-between text-sm">
              <span className="font-semibold text-slate-600">Receber agora</span>
              <span className="text-lg font-bold tabular-nums text-slate-900">
                {formatPdvCurrency(charge)}
              </span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={disabled}
                className="flex-1 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isSubmitting
                  ? "Registrando…"
                  : charge >= unpaidTotal - 0.005
                    ? `Quitar ${formatPdvCurrency(charge)}`
                    : `Receber ${formatPdvCurrency(charge)}`}
              </button>
              {lastReceipt && (
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="rounded-xl border border-slate-300 px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Imprimir
                </button>
              )}
            </div>
          </footer>
        </div>
      </div>

      {lastReceipt &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="thermal-print-root">
            <div className="thermal-receipt thermal-receipt--80">
              <div className="text-center">
                <p className="text-sm font-bold uppercase">
                  {establishmentName || "—"}
                </p>
                <p className="text-[9pt]">COMPROVANTE NÃO FISCAL</p>
                <p className="text-lg font-bold uppercase">{table.label}</p>
              </div>
              <div className="my-1 border-t border-dashed border-black" />
              <p>Emitido: {new Date().toLocaleString("pt-BR")}</p>
              <p>Forma: {paymentMethodLabel(lastReceipt.method)}</p>
              <div className="my-1 border-t border-dashed border-black" />
              <p>Recebido agora: {formatPdvCurrency(lastReceipt.paid)}</p>
              {lastReceipt.change !== null && lastReceipt.change > 0 && (
                <p>Troco: {formatPdvCurrency(lastReceipt.change)}</p>
              )}
              <p>Saldo restante: {formatPdvCurrency(lastReceipt.remaining)}</p>
              {lastReceipt.remaining <= 0.005 && (
                <p className="mt-1 text-center font-bold">
                  *** CONTA QUITADA ***
                </p>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
