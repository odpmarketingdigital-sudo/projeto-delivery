"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { paymentMethodLabel } from "@/lib/paymentLabels";
import { formatPdvCurrency, roundCurrency } from "@/lib/pdv";
import type {
  CashRegisterHistory,
  CashRegisterHistoryEntry,
  CashRegisterMovement,
} from "@/lib/types";

/**
 * Histórico de caixa do PDV (`/painel/pdv` → "Histórico").
 *
 * Abre uma gaveta lateral com os turnos de caixa do período escolhido
 * (`GET /api/cash-register/history`), cada um com o resumo recalculado no
 * servidor a partir dos movimentos (`lib/cashRegister`):
 *
 *  - fundo de troco, vendas por forma de pagamento e por **bandeira do cartão**;
 *  - sangrias/suprimentos e o dinheiro esperado na gaveta;
 *  - conferência do fechamento: contado x esperado x diferença (sobra/falta);
 *  - totais somados de todos os turnos do período.
 *
 * O período é montado no fuso LOCAL do operador (início e fim do dia) e enviado
 * como ISO para a rota; a janela é limitada a `MAX_RANGE_DAYS` dias e a rota
 * devolve no máximo 90 turnos (mesmo teto de `CASH_HISTORY_MAX_SHIFTS`).
 *
 * A tela é somente LEITURA: nada aqui escreve no caixa — abrir/fechar turno e
 * sangria/suprimento continuam no painel do caixa (`PdvCashPanel`).
 */

/** Props da gaveta do histórico. */
export interface PdvCashHistoryProps {
  /** Loja consultada (vem de `useEstablishment` no pai). */
  establishmentId: string;
  /** Fecha a gaveta. */
  onClose: () => void;
}

/**
 * Período máximo aceito pela rota (`CASH_HISTORY_MAX_DAYS` em
 * `lib/cashRegister`). Repetido aqui porque aquele módulo é de servidor.
 */
const MAX_RANGE_DAYS = 366;

/** Turnos devolvidos por consulta (teto da rota). */
const HISTORY_LIMIT = 90;

/** Atalhos de período oferecidos na gaveta. */
type QuickRange = "today" | "7" | "30" | "custom";

/** Dois dígitos com zero à esquerda. */
function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Data local no formato do `<input type="date">` (AAAA-MM-DD). */
function toDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Hoje (fuso do operador). */
function todayInput(): string {
  return toDateInput(new Date());
}

/** Data de N dias atrás (fuso do operador). */
function daysAgoInput(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return toDateInput(date);
}

/** Lê `AAAA-MM-DD` como meia-noite LOCAL. `null` quando inválida. */
function parseDateInput(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    0,
    0,
    0,
    0
  );
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

/** Início do dia local em ISO/UTC (o que a rota espera). */
function dayStartIso(value: string): string | null {
  const date = parseDateInput(value);
  return date ? date.toISOString() : null;
}

/** Fim do dia local (23:59:59.999) em ISO/UTC. */
function dayEndIso(value: string): string | null {
  const date = parseDateInput(value);
  if (!date) return null;
  date.setHours(23, 59, 59, 999);
  return date.toISOString();
}

/** Quantos dias há entre duas datas do formulário (inclusive). */
function rangeDays(start: string, end: string): number {
  const from = parseDateInput(start);
  const to = parseDateInput(end);
  if (!from || !to) return 0;
  return Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
}

/** Data e hora curtas (`12/09/2026 18:32`). */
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

/** Dinheiro contado de um turno fechado (0 quando ainda aberto). */
function countedAmount(entry: CashRegisterHistoryEntry): number {
  return roundCurrency(Number(entry.register.closing_amount) || 0);
}

/** Diferença de conferência do turno (contado - esperado). */
function shiftDifference(entry: CashRegisterHistoryEntry): number {
  const stored = entry.register.difference_amount;
  if (stored !== null && stored !== undefined) {
    return roundCurrency(Number(stored));
  }
  return roundCurrency(countedAmount(entry) - entry.summary.expected_cash);
}

/** `true` quando o turno já foi encerrado (tem conferência). */
function isClosed(entry: CashRegisterHistoryEntry): boolean {
  return Boolean(entry.register.closed_at) || entry.register.status === "closed";
}

/** Forma de pagamento normalizada do movimento (código legado → crédito). */
function normalizeMovementMethod(method: string | null | undefined): string {
  const raw = typeof method === "string" ? method.trim().toLowerCase() : "";
  if (raw === "cartao_salao") return "credito_salao";
  return raw;
}

/** Linha compacta de um movimento da gaveta. */
function movementLabel(movement: CashRegisterMovement): string {
  if (movement.type === "sangria") return "Sangria";
  if (movement.type === "suprimento") return "Suprimento";
  const method = normalizeMovementMethod(movement.payment_method);
  return (
    paymentMethodLabel(
      method,
      null,
      movement.card_brand,
      movement.card_type ?? undefined
    ) || "Venda"
  );
}

export function PdvCashHistory({
  establishmentId,
  onClose,
}: PdvCashHistoryProps) {
  const [startDate, setStartDate] = useState(() => daysAgoInput(29));
  const [endDate, setEndDate] = useState(() => todayInput());
  const [quickRange, setQuickRange] = useState<QuickRange>("30");
  const [history, setHistory] = useState<CashRegisterHistory | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Erro local do formulário (antes de bater na rota). */
  const rangeError = useMemo(() => {
    if (!parseDateInput(startDate) || !parseDateInput(endDate)) {
      return "Informe as duas datas do período (AAAA-MM-DD).";
    }
    if (startDate > endDate) {
      return "A data inicial não pode ser maior que a data final.";
    }
    if (rangeDays(startDate, endDate) > MAX_RANGE_DAYS) {
      return `O período não pode passar de ${MAX_RANGE_DAYS} dias.`;
    }
    return null;
  }, [startDate, endDate]);

  /** Busca o histórico do período (a rota recalcula tudo no servidor). */
  const fetchHistory = useCallback(async () => {
    if (!establishmentId) return;
    if (rangeError) {
      setHistory(null);
      setError(null);
      return;
    }
    const start = dayStartIso(startDate);
    const end = dayEndIso(endDate);
    if (!start || !end) return;

    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        establishment_id: establishmentId,
        start_date: start,
        end_date: end,
        limit: String(HISTORY_LIMIT),
      });
      const res = await fetch(
        `/api/cash-register/history?${params.toString()}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as
        | (CashRegisterHistory & { error?: string })
        | { error?: string };
      if (!res.ok) {
        throw new Error(
          ("error" in data && data.error) ||
            "Falha ao carregar o histórico do caixa."
        );
      }
      setHistory(data as CashRegisterHistory);
    } catch (err) {
      setHistory(null);
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoading(false);
    }
  }, [establishmentId, startDate, endDate, rangeError]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await fetchHistory();
    })();
    return () => {
      active = false;
    };
  }, [fetchHistory]);

  // Esc fecha a gaveta (mesmo atalho dos outros modais do painel).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  /** Atalho de período: ajusta as duas datas (o efeito busca na sequência). */
  const applyQuickRange = useCallback((range: QuickRange) => {
    if (range === "custom") {
      setQuickRange("custom");
      return;
    }
    setQuickRange(range);
    const end = todayInput();
    setEndDate(end);
    setStartDate(
      range === "today" ? end : range === "7" ? daysAgoInput(6) : daysAgoInput(29)
    );
  }, []);

  const entries = history?.entries ?? [];
  const totals = history?.totals ?? null;
  const periodDays = rangeDays(startDate, endDate);

  const methodEntries = Object.entries(totals?.by_method ?? {}).sort(
    (a, b) => b[1] - a[1]
  );
  const brandEntries = Object.entries(totals?.by_card_brand ?? {}).sort(
    (a, b) => b[1] - a[1]
  );

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/50"
      role="dialog"
      aria-modal="true"
      aria-label="Histórico de caixa"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col overflow-hidden bg-white shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 p-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Histórico de caixa
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Turnos de {startDate.split("-").reverse().join("/")} a{" "}
              {endDate.split("-").reverse().join("/")}
              {periodDays > 0 ? ` · ${periodDays} dia(s)` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar histórico"
            className="rounded-lg border border-slate-300 px-2.5 py-1 text-sm font-medium text-slate-600 transition hover:bg-slate-50"
          >
            Fechar
          </button>
        </header>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {/* ---- Período ---------------------------------------------------- */}
          <div className="rounded-xl border border-slate-200 p-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="text-xs font-semibold text-slate-700">
                De
                <input
                  type="date"
                  value={startDate}
                  max={endDate}
                  onChange={(event) => {
                    setStartDate(event.target.value);
                    setQuickRange("custom");
                  }}
                  className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm outline-none focus:border-slate-500"
                />
              </label>
              <label className="text-xs font-semibold text-slate-700">
                Até
                <input
                  type="date"
                  value={endDate}
                  max={todayInput()}
                  onChange={(event) => {
                    setEndDate(event.target.value);
                    setQuickRange("custom");
                  }}
                  className="mt-1 block rounded-lg border border-slate-300 px-2 py-1.5 text-sm outline-none focus:border-slate-500"
                />
              </label>
              <button
                type="button"
                onClick={() => void fetchHistory()}
                disabled={isLoading || Boolean(rangeError)}
                className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoading ? "Buscando…" : "Buscar"}
              </button>
            </div>

            <div className="mt-2 flex flex-wrap gap-1.5">
              {[
                { key: "today" as QuickRange, label: "Hoje" },
                { key: "7" as QuickRange, label: "Últimos 7 dias" },
                { key: "30" as QuickRange, label: "Últimos 30 dias" },
              ].map((option) => (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => applyQuickRange(option.key)}
                  className={`rounded-full px-2.5 py-1 text-xs font-semibold transition ${
                    quickRange === option.key
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            {rangeError && (
              <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-800">
                {rangeError}
              </p>
            )}
          </div>

          {error && (
            <p className="rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700">
              {error}
            </p>
          )}

          {history?.migration_required && (
            <p className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
              A migração do caixa ainda não foi aplicada neste banco: o
              histórico fica vazio até executar{" "}
              <code className="rounded bg-amber-100 px-1">
                20261205000001_create_cash_registers.sql
              </code>{" "}
              e{" "}
              <code className="rounded bg-amber-100 px-1">
                20261206000001_add_card_brand_to_cash_movements.sql
              </code>{" "}
              no Supabase.
            </p>
          )}

          {/* ---- Totais do período ------------------------------------------ */}
          {totals && (
            <section className="rounded-xl border border-slate-200 p-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Total do período
              </h3>
              <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <HistoryStat label="Turnos" value={String(totals.shifts)} />
                <HistoryStat
                  label="Vendas"
                  value={formatPdvCurrency(totals.sales_total)}
                  hint={`${totals.sales_count} venda(s)`}
                />
                <HistoryStat
                  label="Recebido"
                  value={formatPdvCurrency(totals.received_total)}
                  hint={`dinheiro ${formatPdvCurrency(
                    totals.cash_sales_total
                  )}`}
                />
                <HistoryStat
                  label="Diferença"
                  value={formatPdvCurrency(totals.difference_total)}
                  hint="contado - esperado"
                  tone={
                    Math.abs(totals.difference_total) < 0.005
                      ? "neutral"
                      : totals.difference_total > 0
                        ? "positive"
                        : "negative"
                  }
                />
              </dl>

              {methodEntries.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {methodEntries.map(([method, amount]) => (
                    <li
                      key={method}
                      className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600"
                    >
                      {paymentMethodLabel(method) || method} ·{" "}
                      {formatPdvCurrency(amount)}
                    </li>
                  ))}
                </ul>
              )}

              {brandEntries.length > 0 && (
                <ul className="mt-1.5 flex flex-wrap gap-1.5">
                  {brandEntries.map(([brand, amount]) => (
                    <li
                      key={brand}
                      className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700"
                    >
                      {brand} · {formatPdvCurrency(amount)}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* ---- Turnos ------------------------------------------------------ */}
          {isLoading && entries.length === 0 && (
            <p className="p-4 text-center text-sm text-slate-500">
              Carregando turnos…
            </p>
          )}

          {!isLoading && !rangeError && !error && entries.length === 0 && (
            <p className="rounded-xl bg-slate-50 p-4 text-center text-sm text-slate-500">
              Nenhum turno de caixa registrado neste período.
            </p>
          )}

          {entries.map((entry) => (
            <HistoryShiftCard key={entry.register.id} entry={entry} />
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}

/** Cartãozinho de número do resumo do período/turno. */
function HistoryStat({
  label,
  value,
  hint,
  tone = "neutral",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "neutral" | "positive" | "negative";
}) {
  const valueClass =
    tone === "positive"
      ? "text-emerald-700"
      : tone === "negative"
        ? "text-rose-700"
        : "text-slate-900";
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-2">
      <dt className="text-[11px] font-medium text-slate-500">{label}</dt>
      <dd className={`text-sm font-bold ${valueClass}`}>{value}</dd>
      {hint && <dd className="text-[10px] text-slate-500">{hint}</dd>}
    </div>
  );
}

/** Um turno do histórico: resumo, conferência e movimentos. */
function HistoryShiftCard({ entry }: { entry: CashRegisterHistoryEntry }) {
  const { register, summary } = entry;
  const closed = isClosed(entry);
  const difference = shiftDifference(entry);
  const counted = countedAmount(entry);

  const methodEntries = Object.entries(summary.by_method).sort(
    (a, b) => b[1] - a[1]
  );
  const brandEntries = Object.entries(summary.by_card_brand).sort(
    (a, b) => b[1] - a[1]
  );

  return (
    <section className="rounded-xl border border-slate-200 p-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
              closed
                ? "bg-slate-100 text-slate-600"
                : "bg-emerald-100 text-emerald-700"
            }`}
          >
            {closed ? "Fechado" : "Aberto"}
          </span>
          <span className="text-xs text-slate-500">
            {dateTimeLabel(register.opened_at)} →{" "}
            {closed ? dateTimeLabel(register.closed_at) : "agora"}
          </span>
        </div>
        <span className="text-sm font-bold text-slate-900">
          {formatPdvCurrency(summary.sales_total)}
        </span>
      </header>

      <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <HistoryStat
          label="Fundo de troco"
          value={formatPdvCurrency(summary.opening_amount)}
        />
        <HistoryStat
          label="Vendas"
          value={formatPdvCurrency(summary.sales_total)}
          hint={`${summary.sales_count} venda(s)`}
        />
        <HistoryStat
          label="Dinheiro esperado"
          value={formatPdvCurrency(summary.expected_cash)}
          hint="na gaveta"
        />
        <HistoryStat
          label="Sangrias"
          value={formatPdvCurrency(summary.withdrawals_total)}
          hint={`suprimentos ${formatPdvCurrency(summary.supplies_total)}`}
        />
      </dl>

      {methodEntries.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {methodEntries.map(([method, amount]) => (
            <li
              key={method}
              className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600"
            >
              {paymentMethodLabel(method) || method} ·{" "}
              {formatPdvCurrency(amount)}
            </li>
          ))}
        </ul>
      )}

      {brandEntries.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1.5">
          {brandEntries.map(([brand, amount]) => (
            <li
              key={brand}
              className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700"
            >
              {brand} · {formatPdvCurrency(amount)}
            </li>
          ))}
        </ul>
      )}

      {closed && (
        <div className="mt-2 rounded-lg bg-slate-50 p-2 text-xs text-slate-600">
          <div className="flex justify-between">
            <span>Contado no fechamento</span>
            <span className="font-semibold text-slate-900">
              {formatPdvCurrency(counted)}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Esperado pelo sistema</span>
            <span className="font-semibold text-slate-900">
              {formatPdvCurrency(summary.expected_cash)}
            </span>
          </div>
          <div className="flex justify-between">
            <span>{difference >= 0 ? "Sobra" : "Falta"}</span>
            <span
              className={`font-bold ${
                Math.abs(difference) < 0.005
                  ? "text-emerald-700"
                  : "text-rose-700"
              }`}
            >
              {formatPdvCurrency(Math.abs(difference))}
            </span>
          </div>
          {register.closing_notes && (
            <p className="mt-1 text-[11px] text-slate-500">
              Obs.: {register.closing_notes}
            </p>
          )}
        </div>
      )}

      {entry.movements.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-semibold text-slate-600">
            Movimentos ({entry.movements.length})
          </summary>
          <ul className="mt-1 space-y-0.5 text-[11px] text-slate-600">
            {entry.movements.slice(0, 40).map((movement) => {
              const isOut = movement.type === "sangria";
              return (
                <li
                  key={movement.id}
                  className="flex items-start justify-between gap-2"
                >
                  <span className="min-w-0">
                    <span className="font-medium text-slate-800">
                      {movementLabel(movement)}
                    </span>
                    {movement.note ? ` · ${movement.note}` : ""}
                    <span className="block text-[10px] text-slate-400">
                      {dateTimeLabel(movement.created_at)}
                    </span>
                  </span>
                  <span
                    className={
                      isOut ? "font-semibold text-rose-700" : "text-slate-800"
                    }
                  >
                    {isOut ? "-" : "+"}
                    {formatPdvCurrency(Number(movement.amount) || 0)}
                  </span>
                </li>
              );
            })}
            {entry.movements.length > 40 && (
              <li className="text-[10px] text-slate-400">
                + {entry.movements.length - 40} movimento(s) não exibido(s)
              </li>
            )}
          </ul>
        </details>
      )}
    </section>
  );
}
