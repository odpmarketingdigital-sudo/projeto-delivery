"use client";

import { useCallback, useEffect, useState } from "react";
import { paymentMethodLabel } from "@/lib/paymentLabels";
import { formatPdvCurrency, parsePdvMoneyInput, roundCurrency } from "@/lib/pdv";
import type { CashRegisterState } from "@/lib/types";

/**
 * Caixa (gaveta) do PDV de balcão — controle do turno.
 *
 * O componente é só de apresentação + formulários: toda escrita passa por
 * `POST /api/cash-register` (`action: "open" | "movement" | "close"`) e quem
 * executa é o pai (`<PainelPdv>`), que guarda o `CashRegisterState`. A rota já
 * devolve o estado recalculado, então a tela não precisa de um segundo GET.
 *
 * Regras que aparecem aqui:
 *  - **Abrir** (`open`): fundo de troco opcional; se já existe turno aberto a
 *    API responde 409 e a mensagem chega em `state`/`error` do pai;
 *  - **Sangria/suprimento** (`movement`): retirada/reforço de dinheiro. Sangria
 *    nunca passa do dinheiro esperado na gaveta (o servidor valida);
 *  - **Fechar** (`close`): o operador digita o dinheiro contado e a tela mostra,
 *    em tempo real, o esperado e a sobra/falta (`closing_amount -
 *    expected_amount`), exatamente como o servidor grava.
 *
 * Sem a migração `20261205000001_create_cash_registers.sql` a API devolve
 * `state.migration_required` — o painel apenas avisa: o PDV continua vendendo
 * (a venda sai com `cash_warning`), só não movimenta a gaveta.
 */

/** Ações aceitas por `POST /api/cash-register`. */
export type PdvCashAction = "open" | "movement" | "close";

/** Props do painel do caixa. */
export interface PdvCashPanelProps {
  /** Estado atual (`null` enquanto a primeira busca não termina). */
  state: CashRegisterState | null;
  /** Buscando o estado do caixa. */
  isLoading: boolean;
  /** Ação de caixa em andamento (desabilita os botões). */
  isBusy: boolean;
  /** Erro da última busca/ação (exibido dentro do painel). */
  error: string | null;
  /**
   * Executa a ação no servidor. Devolve a mensagem de sucesso (o diálogo fecha)
   * ou `null` quando falhou — nesse caso o erro aparece em `error`.
   */
  onAction: (
    action: PdvCashAction,
    payload: Record<string, unknown>
  ) => Promise<string | null>;
  /** Recarrega o estado (GET). */
  onRefresh: () => void;
  /** Abre a gaveta do histórico de caixa (turnos por período). */
  onOpenHistory: () => void;
}

/** Diálogo aberto no painel (null = nenhum). */
type CashDialog =
  | { kind: "open" }
  | { kind: "movement"; type: "sangria" | "suprimento" }
  | { kind: "close" }
  | null;

/**
 * Teto de sanidade dos valores digitados no caixa (mesmo da API).
 * A conversão do texto em R$ vem de `parsePdvMoneyInput` (`lib/pdv`), usada
 * também pelo checkout — assim a conferência do fechamento e o valor enviado
 * ao servidor são lidos exatamente do mesmo jeito.
 */

/** Data e hora curtas (abertura do turno / última conferência). */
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

/** Título do diálogo conforme a ação. */
const DIALOG_COPY: Record<
  "open" | "sangria" | "suprimento" | "close",
  { title: string; hint: string; action: string; label: string }
> = {
  open: {
    title: "Abrir o caixa",
    hint: "Informe o fundo de troco que já está na gaveta (pode ser R$ 0,00).",
    action: "Abrir caixa",
    label: "Fundo de troco (R$)",
  },
  sangria: {
    title: "Sangria (retirada)",
    hint: "Retirada de dinheiro da gaveta. Não pode passar do dinheiro esperado.",
    action: "Lançar sangria",
    label: "Valor retirado (R$)",
  },
  suprimento: {
    title: "Suprimento (reforço)",
    hint: "Dinheiro colocado na gaveta para reforçar o troco.",
    action: "Lançar suprimento",
    label: "Valor colocado (R$)",
  },
  close: {
    title: "Fechar o caixa",
    hint: "Digite o dinheiro contado na gaveta. O sistema compara com o esperado.",
    action: "Fechar caixa",
    label: "Dinheiro contado (R$)",
  },
};

export function PdvCashPanel({
  state,
  isLoading,
  isBusy,
  error,
  onAction,
  onRefresh,
  onOpenHistory,
}: PdvCashPanelProps) {
  const [dialog, setDialog] = useState<CashDialog>(null);
  const [amountInput, setAmountInput] = useState("");
  const [notes, setNotes] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const register = state?.register ?? null;
  const summary = state?.summary ?? null;
  const expectedCash = summary?.expected_cash ?? 0;
  const isOpen = Boolean(register);

  const countedCash = parsePdvMoneyInput(amountInput);
  const difference = roundCurrency(countedCash - expectedCash);

  const openDialog = useCallback(
    (next: NonNullable<CashDialog>) => {
      setDialog(next);
      setNotes("");
      setDialogError(null);
      // O fechamento já vem com o valor esperado: se o operador não mexer,
      // a conferência bate e a diferença fica em R$ 0,00.
      setAmountInput(
        next.kind === "close" && expectedCash > 0
          ? expectedCash.toFixed(2).replace(".", ",")
          : ""
      );
    },
    [expectedCash]
  );

  const closeDialog = useCallback(() => {
    setDialog(null);
    setAmountInput("");
    setNotes("");
    setDialogError(null);
  }, []);

  // Esc fecha o diálogo (mesmo atalho dos outros modais do painel).
  useEffect(() => {
    if (!dialog) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeDialog();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [dialog, closeDialog]);

  const submit = useCallback(async () => {
    if (!dialog || isSubmitting || isBusy) return;

    if (dialog.kind === "movement" && parsePdvMoneyInput(amountInput) <= 0) {
      setDialogError("Informe um valor maior que zero.");
      return;
    }
    if (dialog.kind === "close" && !amountInput.trim()) {
      setDialogError("Informe o dinheiro contado (pode ser 0,00).");
      return;
    }

    setIsSubmitting(true);
    setDialogError(null);
    try {
      const payload: Record<string, unknown> =
        dialog.kind === "open"
          ? { opening_amount: amountInput, notes }
          : dialog.kind === "movement"
            ? { type: dialog.type, amount: amountInput, notes }
            : { closing_amount: amountInput, notes };

      // `onAction` devolve a mensagem de sucesso; `null` = erro (fica em `error`).
      const message = await onAction(dialog.kind, payload);
      if (message) closeDialog();
      else setDialogError("Não foi possível concluir. Veja o aviso do caixa.");
    } finally {
      setIsSubmitting(false);
    }
  }, [dialog, isSubmitting, isBusy, amountInput, notes, onAction, closeDialog]);

  const copy = dialog
    ? DIALOG_COPY[dialog.kind === "movement" ? dialog.type : dialog.kind]
    : null;

  const statusLabel = state?.migration_required
    ? "Migração pendente"
    : isOpen
      ? "Aberto"
      : "Fechado";

  const statusClass = state?.migration_required
    ? "bg-amber-100 text-amber-700"
    : isOpen
      ? "bg-emerald-100 text-emerald-700"
      : "bg-slate-100 text-slate-600";

  const statusDotClass = state?.migration_required
    ? "bg-amber-500"
    : isOpen
      ? "bg-emerald-500"
      : "bg-slate-400";

  return (
    <>
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <header className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Caixa</h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${statusClass}`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`}
                />
                {statusLabel}
              </span>
            </div>
            {register && (
              <p className="mt-1 text-[11px] text-slate-500">
                Turno aberto em{" "}
                <span className="tabular-nums">
                  {dateTimeLabel(register.opened_at)}
                </span>
              </p>
            )}
          </div>
        </header>

        {state?.migration_required && (
          <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
            A migração do caixa ainda não foi aplicada neste banco. As vendas
            continuam funcionando, mas nada é lançado na gaveta.
          </p>
        )}

        <dl className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <CashStat
            label="Fundo de troco"
            value={formatPdvCurrency(summary?.opening_amount ?? 0)}
          />
          <CashStat
            label="Vendas no turno"
            value={formatPdvCurrency(summary?.sales_total ?? 0)}
            hint={`${summary?.sales_count ?? 0} venda(s)`}
          />
          <CashStat
            label="Dinheiro esperado"
            value={formatPdvCurrency(expectedCash)}
            hint="na gaveta"
            highlight
          />
          <CashStat
            label="Sangrias"
            value={formatPdvCurrency(summary?.withdrawals_total ?? 0)}
            hint={`suprimentos ${formatPdvCurrency(summary?.supplies_total ?? 0)}`}
          />
        </dl>

        {summary && Object.keys(summary.by_method).length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {Object.entries(summary.by_method).map(([method, amount]) => (
              <li
                key={method}
                className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-medium tabular-nums text-slate-600"
              >
                {paymentMethodLabel(method) || method} ·{" "}
                {formatPdvCurrency(amount)}
              </li>
            ))}
          </ul>
        )}

        {summary && Object.keys(summary.by_card_brand).length > 0 && (
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {Object.entries(summary.by_card_brand).map(([brand, amount]) => (
              <li
                key={brand}
                className="rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold tabular-nums text-indigo-700"
              >
                {brand} · {formatPdvCurrency(amount)}
              </li>
            ))}
          </ul>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          {!isOpen && (
            <button
              type="button"
              onClick={() => openDialog({ kind: "open" })}
              disabled={isBusy || Boolean(state?.migration_required)}
              className="inline-flex h-9 items-center justify-center rounded-lg bg-emerald-600 px-3 text-sm font-semibold text-white transition hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Abrir caixa
            </button>
          )}
          {isOpen && (
            <>
              <button
                type="button"
                onClick={() => openDialog({ kind: "movement", type: "sangria" })}
                disabled={isBusy}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-700 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Sangria
              </button>
              <button
                type="button"
                onClick={() =>
                  openDialog({ kind: "movement", type: "suprimento" })
                }
                disabled={isBusy}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-700 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Suprimento
              </button>
              <button
                type="button"
                onClick={() => openDialog({ kind: "close" })}
                disabled={isBusy}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-rose-300 bg-white px-3 text-sm font-semibold text-rose-700 transition hover:bg-rose-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Fechar caixa
              </button>
            </>
          )}
          <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
            <button
              type="button"
              onClick={onOpenHistory}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-600 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-4 w-4"
              >
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
                <path d="M12 7v5l3 2" />
              </svg>
              Histórico
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-600 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`}
              >
                <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
                <path d="M3 21v-5h5" />
                <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
              {isLoading ? "Atualizando…" : "Atualizar"}
            </button>
          </div>
        </div>

        {error && (
          <p className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </p>
        )}

        {state?.last_closed && (
          <p className="mt-3 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-500">
            Última conferência:{" "}
            <span className="tabular-nums">
              {dateTimeLabel(state.last_closed.closed_at)}
            </span>{" "}
            · contado{" "}
            <span className="font-medium tabular-nums text-slate-700">
              {formatPdvCurrency(state.last_closed.closing_amount ?? 0)}
            </span>{" "}
            · esperado{" "}
            <span className="font-medium tabular-nums text-slate-700">
              {formatPdvCurrency(state.last_closed.expected_amount ?? 0)}
            </span>{" "}
            ·{" "}
            <span
              className={
                (state.last_closed.difference_amount ?? 0) === 0
                  ? "font-semibold tabular-nums text-emerald-700"
                  : "font-semibold tabular-nums text-rose-700"
              }
            >
              diferença{" "}
              {formatPdvCurrency(state.last_closed.difference_amount ?? 0)}
            </span>
          </p>
        )}
      </section>

      {dialog && copy && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label={copy.title}
          onClick={closeDialog}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-slate-900">
              {copy.title}
            </h3>
            <p className="mt-1 text-xs text-slate-500">{copy.hint}</p>

            <label className="mt-4 block text-xs font-semibold text-slate-700">
              {copy.label}
              <input
                type="text"
                inputMode="decimal"
                value={amountInput}
                onChange={(event) => setAmountInput(event.target.value)}
                placeholder="0,00"
                autoFocus
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-right text-lg font-semibold tabular-nums text-slate-900 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
              />
            </label>

            {dialog.kind === "close" && (
              <dl className="mt-3 space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                <div className="flex items-center justify-between gap-3">
                  <dt>Esperado na gaveta</dt>
                  <dd className="font-semibold tabular-nums text-slate-900">
                    {formatPdvCurrency(expectedCash)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt>Contado</dt>
                  <dd className="font-semibold tabular-nums text-slate-900">
                    {formatPdvCurrency(countedCash)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3 border-t border-slate-200 pt-1.5">
                  <dt>{difference >= 0 ? "Sobra" : "Falta"}</dt>
                  <dd
                    className={
                      difference === 0
                        ? "font-bold tabular-nums text-emerald-700"
                        : "font-bold tabular-nums text-rose-700"
                    }
                  >
                    {formatPdvCurrency(Math.abs(difference))}
                  </dd>
                </div>
              </dl>
            )}

            {dialog.kind === "movement" && (
              <p className="mt-3 text-[11px] text-slate-500">
                Dinheiro esperado na gaveta hoje:{" "}
                {formatPdvCurrency(expectedCash)}
              </p>
            )}

            <label className="mt-3 block text-xs font-semibold text-slate-700">
              Observação (opcional)
              <input
                type="text"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder={
                  dialog.kind === "close"
                    ? "Ex.: turno da noite"
                    : "Ex.: troco para o almoço"
                }
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
              />
            </label>

            {dialogError && (
              <p className="mt-3 rounded-xl bg-rose-50 p-2 text-xs text-rose-700">
                {dialogError}
              </p>
            )}

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closeDialog}
                className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-600 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={isSubmitting || isBusy}
                className="inline-flex h-9 items-center justify-center rounded-lg bg-slate-900 px-3 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSubmitting ? "Enviando…" : copy.action}
              </button>
            </div>
          </div>
        </div>
      )}

    </>
  );
}

/** Cartãozinho de número do resumo do turno. */
function CashStat({
  label,
  value,
  hint,
  highlight = false,
}: {
  label: string;
  value: string;
  hint?: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={`rounded-xl border p-2.5 ${
        highlight
          ? "border-emerald-200 bg-emerald-50"
          : "border-slate-200 bg-slate-50"
      }`}
    >
      <dt className="text-[11px] font-medium text-slate-500">{label}</dt>
      <dd
        className={`mt-0.5 text-sm font-bold tabular-nums ${
          highlight ? "text-emerald-700" : "text-slate-900"
        }`}
      >
        {value}
      </dd>
      {hint && (
        <dd className="text-[10px] tabular-nums text-slate-500">{hint}</dd>
      )}
    </div>
  );
}


