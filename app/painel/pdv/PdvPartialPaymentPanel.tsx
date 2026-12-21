"use client";

import {
  IN_STORE_PAYMENT_OPTIONS,
  inStoreCardType,
  normalizeInStorePaymentMethod,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  PDV_CARD_BRAND_NONE,
  PDV_CARD_BRAND_OPTIONS,
  PDV_CARD_BRAND_OTHER,
  PDV_CASH_QUICK_AMOUNTS,
  formatPdvCurrency,
  formatPdvMoneyInput,
  type PdvPartialPaymentPlan,
} from "@/lib/pdv";
import type { PdvPartialSale } from "@/lib/types";

/**
 * Bloco de "Pagamento parcial / dividir" do PDV de balcão.
 *
 * Mostra Total / Já pago / Restante a pagar, o campo "Valor a receber agora",
 * a forma de pagamento (Dinheiro, Pix, Crédito, Débito, Vale…), o seletor de
 * bandeira no cartão e o dinheiro entregue (quando é dinheiro) com o troco — e
 * o botão "Registrar pagamento parcial". Cada parcela é enviada uma por vez para
 * `POST /api/pdv/payments`, então a venda pode ser quitada com várias formas
 * (ex.: R$ 100,00 em R$ 30,00 Dinheiro + R$ 70,00 Crédito).
 *
 * O componente é só apresentação: o cálculo/validação da parcela
 * (`planPdvPartialPayment`) e as chamadas de API ficam no `PainelPdv`, com as
 * MESMAS funções puras usadas pelo servidor.
 */

/** Forma de pagamento de uma parcela já recebida (exibição na lista). */
export interface PdvPartialPaymentSnapshot {
  method: InStorePaymentMethod;
  amount: number;
  cardType: string | null;
  cardBrand: string | null;
  cashReceived: number | null;
  changeAmount: number | null;
  createdAt: string;
}

/** Venda em pagamento parcial exibida no bloco (resumo + parcelas). */
export interface PdvPartialSaleSummary {
  orderNumber: string;
  senha: string | null;
  payments: PdvPartialPaymentSnapshot[];
}

/** Props do bloco de pagamento parcial. */
export interface PdvPartialPaymentPanelProps {
  /** Total da venda (carrinho ou venda em andamento). */
  total: number;
  /** Já recebido (`0` antes da primeira parcela). */
  paid: number;
  /** Restante a pagar. */
  remaining: number;
  /** Venda em andamento (`null` = ainda será criada na primeira parcela). */
  sale: PdvPartialSaleSummary | null;
  /** Pré-visualização da parcela (mesma regra do servidor). */
  plan: PdvPartialPaymentPlan;
  /** "30,00" — texto do campo Valor a receber agora. */
  amountInput: string;
  onAmountChange: (value: string) => void;
  method: InStorePaymentMethod;
  onMethodChange: (method: InStorePaymentMethod) => void;
  cardBrandOption: string;
  onCardBrandOptionChange: (value: string) => void;
  cardBrandCustom: string;
  onCardBrandCustomChange: (value: string) => void;
  /** "100,00" — dinheiro entregue na parcela em dinheiro. */
  cashInput: string;
  onCashChange: (value: string) => void;
  onRegister: () => void;
  isSubmitting: boolean;
  /** `true` quando o carrinho está vazio (primeira parcela exige itens). */
  isCartEmpty: boolean;
  /** Vendas com pagamento parcial em aberto (lista para retomar). */
  openSales: PdvPartialSale[];
  isLoadingOpenSales: boolean;
  openSalesError: string | null;
  /** Migração `pdv_partial_payments` pendente. */
  migrationRequired: boolean;
  onResume: (sale: PdvPartialSale) => void;
  /** Fecha a tela deixando a venda "Parcialmente paga". */
  onLeave: () => void;
  /** Desabilita o bloco inteiro (ex.: sem loja selecionada). */
  disabled?: boolean;
}

/** Campo de texto padrão (mesmo foco emerald do checkout). */
const FIELD_CLASS =
  "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-60";

/** Select compacto (forma de pagamento/bandeira). */
const SELECT_CLASS =
  "rounded-lg border border-slate-300 bg-white px-2 py-2 text-sm text-slate-700 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-60";

/** Horário curto de uma parcela ("14:32"). */
function timeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

/** Rótulo completo da forma de pagamento da parcela (com cartão/bandeira). */
function paymentLabel(payment: PdvPartialPaymentSnapshot): string {
  return paymentMethodLabel(
    payment.method,
    null,
    payment.cardBrand,
    payment.cardType
  );
}

/** Bloco de pagamento parcial (Total / Já pago / Restante + formulário). */
export function PdvPartialPaymentPanel({
  total,
  paid,
  remaining,
  sale,
  plan,
  amountInput,
  onAmountChange,
  method,
  onMethodChange,
  cardBrandOption,
  onCardBrandOptionChange,
  cardBrandCustom,
  onCardBrandCustomChange,
  cashInput,
  onCashChange,
  onRegister,
  isSubmitting,
  isCartEmpty,
  openSales,
  isLoadingOpenSales,
  openSalesError,
  migrationRequired,
  onResume,
  onLeave,
  disabled = false,
}: PdvPartialPaymentPanelProps) {
  const isCash = method === "dinheiro";
  const isCard = inStoreCardType(method) !== null;
  const blockedReason =
    !sale && isCartEmpty
      ? "Adicione ao menos um item à venda."
      : plan.error;
  const canRegister = !disabled && !isSubmitting && !blockedReason;

  return (
    <div className="space-y-2.5">
      {/* Total / Já pago / Restante a pagar */}
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-xl border border-slate-200 bg-white p-2">
          <p className="text-[10px] font-semibold uppercase text-slate-500">
            Total
          </p>
          <p className="text-sm font-bold tabular-nums text-slate-900">
            {formatPdvCurrency(total)}
          </p>
        </div>
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2">
          <p className="text-[10px] font-semibold uppercase text-emerald-700">
            Já pago
          </p>
          <p className="text-sm font-bold tabular-nums text-emerald-700">
            {formatPdvCurrency(paid)}
          </p>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-2">
          <p className="text-[10px] font-semibold uppercase text-amber-700">
            Restante a pagar
          </p>
          <p className="text-sm font-bold tabular-nums text-amber-700">
            {formatPdvCurrency(remaining)}
          </p>
        </div>
      </div>

      {migrationRequired && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-800">
          Pagamento parcial indisponível: execute a migração
          20261221000001_create_pdv_partial_payments.sql no Supabase.
        </p>
      )}

      {/* Venda em andamento: status + parcelas recebidas */}
      {sale && (
        <div className="space-y-1.5 rounded-xl border border-amber-200 bg-amber-50/70 p-2.5">
          <div className="flex items-start justify-between gap-2">
            <p className="text-xs font-semibold text-amber-900">
              Venda {sale.orderNumber}
              {sale.senha ? ` · senha ${sale.senha}` : ""} ·{" "}
              <span className="uppercase">Parcialmente paga</span>
            </p>
            <button
              type="button"
              onClick={onLeave}
              disabled={isSubmitting}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-amber-800 transition hover:bg-amber-100 hover:underline disabled:opacity-50"
            >
              Encerrar por agora
            </button>
          </div>
          <ul className="space-y-1">
            {sale.payments.map((payment, index) => (
              <li
                key={`${payment.createdAt}-${index}`}
                className="flex items-center justify-between gap-2 rounded-lg bg-white/80 px-2 py-1 text-[11px] text-slate-700"
              >
                <span className="min-w-0 truncate">
                  {paymentLabel(payment)}
                  {payment.changeAmount && payment.changeAmount > 0
                    ? ` · troco ${formatPdvCurrency(payment.changeAmount)}`
                    : ""}
                </span>
                <span className="shrink-0 font-semibold tabular-nums text-slate-900">
                  {formatPdvCurrency(payment.amount)}
                  <span className="ml-1 font-normal text-slate-400">
                    {timeLabel(payment.createdAt)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <p className="text-[11px] leading-snug text-amber-800">
            O que já foi recebido está no caixa. Se encerrar agora, o pedido
            fica com o status &quot;Parcialmente pago&quot; para retomar depois.
          </p>
        </div>
      )}

      {/* Formulário da parcela: valor + forma + (bandeira | dinheiro/troco) */}
      <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-2.5">
        <div>
          <label
            htmlFor="pdv-parcial-valor"
            className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
          >
            Valor a receber agora (R$)
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id="pdv-parcial-valor"
              type="text"
              inputMode="decimal"
              value={amountInput}
              onChange={(event) => onAmountChange(event.target.value)}
              placeholder="0,00"
              disabled={disabled || isSubmitting}
              className={`w-full text-right font-semibold tabular-nums ${FIELD_CLASS}`}
            />
            <button
              type="button"
              onClick={() => onAmountChange(formatPdvMoneyInput(remaining))}
              disabled={disabled || isSubmitting || remaining <= 0}
              title="Preencher com o restante"
              className="h-9 shrink-0 rounded-lg border border-slate-300 bg-white px-2 text-[11px] font-semibold text-slate-600 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50"
            >
              Restante
            </button>
          </div>
        </div>

        <div>
          <label
            htmlFor="pdv-parcial-forma"
            className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
          >
            Forma de pagamento
          </label>
          <select
            id="pdv-parcial-forma"
            value={method}
            onChange={(event) =>
              onMethodChange(
                normalizeInStorePaymentMethod(event.target.value)
              )
            }
            disabled={disabled || isSubmitting}
            className={`w-full ${SELECT_CLASS}`}
          >
            {IN_STORE_PAYMENT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        {isCard && (
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={cardBrandOption}
              onChange={(event) => onCardBrandOptionChange(event.target.value)}
              aria-label="Bandeira do cartão"
              disabled={disabled || isSubmitting}
              className={`min-w-[140px] flex-1 text-xs ${SELECT_CLASS}`}
            >
              <option value={PDV_CARD_BRAND_NONE}>
                Bandeira (opcional)
              </option>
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
                onChange={(event) => onCardBrandCustomChange(event.target.value)}
                placeholder="Bandeira"
                aria-label="Nome da bandeira"
                disabled={disabled || isSubmitting}
                className={`w-28 shrink-0 text-xs ${FIELD_CLASS}`}
              />
            )}
          </div>
        )}

        {isCash && (
          <div className="space-y-1.5 border-t border-slate-100 pt-2">
            <label
              htmlFor="pdv-parcial-dinheiro"
              className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
            >
              Dinheiro entregue (troco)
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                id="pdv-parcial-dinheiro"
                type="text"
                inputMode="decimal"
                value={cashInput}
                onChange={(event) => onCashChange(event.target.value)}
                placeholder="0,00 (opcional)"
                disabled={disabled || isSubmitting}
                className={`min-w-28 flex-1 text-right tabular-nums ${FIELD_CLASS}`}
              />
              {PDV_CASH_QUICK_AMOUNTS.map((amount) => (
                <button
                  key={amount}
                  type="button"
                  onClick={() => onCashChange(formatPdvMoneyInput(amount))}
                  disabled={disabled || isSubmitting}
                  title={`Cliente entregou R$ ${amount},00`}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold tabular-nums text-slate-600 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:opacity-50"
                >
                  R$ {amount}
                </button>
              ))}
            </div>
            {plan.change > 0 && (
              <p className="text-right text-[11px] font-semibold tabular-nums text-emerald-700">
                Troco: {formatPdvCurrency(plan.change)}
              </p>
            )}
          </div>
        )}
        {blockedReason ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] leading-snug text-amber-800">
            {blockedReason}
          </p>
        ) : (
          <p className="text-[11px] leading-snug text-slate-500">
            {plan.settled
              ? "Este recebimento quita a venda: o cupom final é liberado na hora."
              : `Após este recebimento restam ${formatPdvCurrency(
                  plan.remainingAfter
                )}.`}
          </p>
        )}

        <button
          type="button"
          onClick={onRegister}
          disabled={!canRegister}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSubmitting
            ? "Registrando…"
            : plan.settled && plan.amount > 0
              ? `Registrar e quitar · ${formatPdvCurrency(plan.amount)}`
              : plan.amount > 0
                ? `Registrar pagamento parcial · ${formatPdvCurrency(
                    plan.amount
                  )}`
                : "Registrar pagamento parcial"}
        </button>
      </div>

      {/* Vendas com pagamento parcial em aberto (retomar recebimento) */}
      {!sale && (
        <div className="space-y-1.5 rounded-xl border border-slate-200 bg-white p-2.5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Pagamentos parciais em aberto
          </p>
          {isLoadingOpenSales ? (
            <p className="text-[11px] text-slate-500">Carregando…</p>
          ) : openSalesError ? (
            <p className="text-[11px] text-rose-700">{openSalesError}</p>
          ) : openSales.length === 0 ? (
            <p className="text-[11px] text-slate-500">
              Nenhuma venda com pagamento parcial em aberto.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {openSales.map((open) => (
                <li
                  key={open.order_id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-slate-800">
                      {open.order_number}
                      {open.senha ? ` · senha ${open.senha}` : ""} ·{" "}
                      {open.customer_name ?? "—"}
                    </p>
                    <p className="text-[11px] tabular-nums text-slate-500">
                      {formatPdvCurrency(open.paid_total)} de{" "}
                      {formatPdvCurrency(open.total)} · restam{" "}
                      {formatPdvCurrency(open.remaining_total)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onResume(open)}
                    disabled={disabled || isSubmitting}
                    className="shrink-0 rounded-lg border border-emerald-300 bg-white px-2 py-1 text-[11px] font-semibold text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-50"
                  >
                    Continuar
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
