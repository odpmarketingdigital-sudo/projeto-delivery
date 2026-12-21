"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  IN_STORE_PAYMENT_OPTIONS,
  normalizeInStorePaymentMethod,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import { formatPdvCurrency } from "@/lib/pdv";
import { TablePaymentModal } from "@/app/painel/mesas/TablePaymentModal";
import type { RestaurantTable, TableSession } from "@/lib/types";

/**
 * “Mesas em aberto” do PDV de balcão.
 *
 * O caixa costuma ser quem recebe a conta do salão no fim do turno: em vez de
 * obrigar o operador a abrir `/painel/mesas`, este modal lista as mesas com
 * sessão aberta e fecha a conta na forma escolhida aqui.
 *
 * O recebimento é o MESMO de `/painel/mesas`: abre o `TablePaymentModal`
 * (pagamento total, parcial ou divisão — com o switch opcional "Cobrar taxa de
 * garçom") e grava em `POST /api/tables/payments`. Quem quita os pedidos é a
 * API — e ela também lança consumo + taxa na gaveta do turno aberto
 * (best-effort, `cash_movements`); sem caixa aberto a mesa fecha igual, só não
 * movimenta a gaveta.
 */

/** Props do modal. */
export interface PdvOpenTablesModalProps {
  /** Loja dona das mesas. */
  establishmentId: string;
  /** Nome da loja (cabeçalho do comprovante térmico). */
  establishmentName?: string;
  /** Fecha o modal. */
  onClose: () => void;
  /**
   * Chamado depois de liberar uma mesa: o pai mostra o aviso e atualiza o
   * resumo do caixa (a venda pode ter entrado na gaveta).
   */
  onClosed: (message: string) => void;
}

/**
 * Payload de `GET /api/tables/session` consumido pelo recebimento.
 *
 * A taxa de garçom vem em `service_fee_percent` (configuração da loja) e
 * `service_fee_total` (o que já foi recebido de taxa nesta sessão); ambos
 * ausentes em respostas sem a migração `20261219000001`.
 */
type SessionPayload = {
  orders?: TableSession["orders"];
  open_orders?: number;
  open_total?: number;
  paid_total?: number;
  unpaid_total?: number;
  item_payments?: TableSession["item_payments"];
  service_fee_percent?: number | string | null;
  service_fee_total?: number | string | null;
};

/** Converte o payload da sessão no formato de `TableSession`. */
function toTableSession(data: SessionPayload): TableSession {
  return {
    orders: data.orders ?? [],
    open_orders: Number(data.open_orders) || 0,
    open_total: Number(data.open_total) || 0,
    paid_total: Number(data.paid_total) || 0,
    unpaid_total: Number(data.unpaid_total) || 0,
    item_payments: data.item_payments ?? [],
    service_fee_percent: Number(data.service_fee_percent) || 0,
    service_fee_total: Number(data.service_fee_total) || 0,
  };
}

export function PdvOpenTablesModal({
  establishmentId,
  establishmentName = "",
  onClose,
  onClosed,
}: PdvOpenTablesModalProps) {
  const [tables, setTables] = useState<RestaurantTable[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] =
    useState<InStorePaymentMethod>("dinheiro");
  const [paymentTarget, setPaymentTarget] = useState<{
    table: RestaurantTable;
    session: TableSession;
    /** Forma escolhida no seletor do modal (pré-seleciona o recebimento). */
    initialMethod: InStorePaymentMethod;
  } | null>(null);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);

  const fetchTables = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch(
        `/api/tables?establishment_id=${encodeURIComponent(establishmentId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        tables?: RestaurantTable[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao carregar as mesas.");
      }
      setTables(data.tables ?? []);
      setError(null);
    } catch (err) {
      setTables([]);
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoading(false);
    }
  }, [establishmentId]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await fetchTables();
    })();
    return () => {
      active = false;
    };
  }, [fetchTables]);

  // Esc fecha o modal (mesmo atalho dos outros modais do painel).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const openTables = useMemo(
    () => tables.filter((table) => table.status !== "livre"),
    [tables]
  );

  const openPayment = useCallback(
    async (
      table: RestaurantTable,
      initialMethod: InStorePaymentMethod = "dinheiro"
    ) => {
      setLoadingSessionId(table.id);
      setError(null);
      try {
        const res = await fetch(
          `/api/tables/session?table_id=${encodeURIComponent(table.id)}`,
          { cache: "no-store" }
        );
        const data = (await res.json().catch(() => ({}))) as SessionPayload & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao carregar a comanda da mesa.");
        }
        setPaymentTarget({
          table,
          session: toTableSession(data),
          initialMethod,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        setLoadingSessionId(null);
      }
    },
    []
  );

  const refreshPaymentSession = useCallback(
    async (table: RestaurantTable, initialMethod: InStorePaymentMethod) => {
      try {
        const res = await fetch(
          `/api/tables/session?table_id=${encodeURIComponent(table.id)}`,
          { cache: "no-store" }
        );
        if (!res.ok) return;
        const data = (await res.json().catch(() => ({}))) as SessionPayload;
        setPaymentTarget({
          table,
          session: toTableSession(data),
          initialMethod,
        });
      } catch {
        // Mantém a sessão anterior; o próximo clique tenta de novo.
      }
    },
    []
  );

  /**
   * Fecha a mesa direto por `PUT /api/tables { action: "close" }` — só vale
   * quando não há saldo a receber (consumo todo marcado como pago na comanda).
   */
  const handleCloseTable = useCallback(
    async (table: RestaurantTable) => {
      setBusyId(table.id);
      setError(null);
      try {
        const res = await fetch("/api/tables", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: table.id,
            action: "close",
            payment_method: paymentMethod,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          closed_orders?: number;
          cash_movements?: number;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao fechar a conta da mesa.");
        }
        const closed = Number(data.closed_orders) || 0;
        const cashMovements = Number(data.cash_movements) || 0;
        onClosed(
          `${table.label} liberada${closed > 0 ? ` (${closed} pedido(s))` : ""} · recebido em ${paymentMethodLabel(paymentMethod)}${
            cashMovements > 0
              ? ` · ${cashMovements} lançamento(s) no caixa`
              : ""
          }.`
        );
        await fetchTables();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        setBusyId(null);
      }
    },
    [paymentMethod, fetchTables, onClosed]
  );

  /**
   * Recebimento de uma mesa: com saldo em aberto abre o `TablePaymentModal`
   * (forma pré-selecionada, divisão e switch opcional da taxa de garçom); sem
   * saldo, libera a mesa direto — não há consumo a receber nem base para taxa.
   */
  const handleReceive = useCallback(
    (table: RestaurantTable) => {
      const openTotal = Number(table.open_total) || 0;
      const paidTotal = Number(table.paid_total) || 0;
      if (openTotal - paidTotal > 0.005) {
        void openPayment(table, paymentMethod);
        return;
      }
      void handleCloseTable(table);
    },
    [openPayment, handleCloseTable, paymentMethod]
  );

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Mesas em aberto"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 p-4">
          <div>
            <h3 className="flex flex-wrap items-center gap-2 text-base font-semibold text-slate-900">
              Mesas em aberto
              {!isLoading && openTables.length > 0 && (
                <span className="inline-flex min-w-6 items-center justify-center rounded-full bg-emerald-50 px-1.5 py-0.5 text-[11px] font-bold tabular-nums text-emerald-700 ring-1 ring-inset ring-emerald-200">
                  {openTables.length}
                </span>
              )}
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Feche a conta na forma recebida. A venda entra na gaveta quando o
              caixa está aberto.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              className="h-5 w-5"
            >
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div className="border-b border-slate-200 bg-slate-50 p-4">
          <label
            htmlFor="pdv-mesas-forma"
            className="mb-1 block text-xs font-semibold text-slate-700"
          >
            Forma de pagamento recebida
          </label>
          <select
            id="pdv-mesas-forma"
            value={paymentMethod}
            onChange={(event) =>
              setPaymentMethod(normalizeInStorePaymentMethod(event.target.value))
            }
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
          >
            {IN_STORE_PAYMENT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {error && (
            <p className="mb-3 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700">
              {error}
            </p>
          )}

          {isLoading ? (
            <p className="text-sm text-slate-500">Carregando mesas…</p>
          ) : openTables.length === 0 ? (
            <p className="rounded-xl bg-slate-50 p-4 text-center text-sm text-slate-500">
              Nenhuma mesa com conta aberta.
            </p>
          ) : (
            <ul className="space-y-2">
              {openTables.map((table) => {
                const openTotal = Number(table.open_total) || 0;
                const paidTotal = Number(table.paid_total) || 0;
                const unpaid = Math.max(0, openTotal - paidTotal);
                return (
                  <li
                    key={table.id}
                    className="rounded-xl border border-slate-200 p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900">
                          <span className="truncate">{table.label}</span>
                          {table.status === "fechando" && (
                            <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                              conta pedida
                            </span>
                          )}
                        </p>
                        <p className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                          {Number(table.open_orders) || 0} pedido(s) · consumo{" "}
                          {formatPdvCurrency(openTotal)}
                        </p>
                        {paidTotal > 0 && (
                          <p className="mt-0.5 text-[11px] tabular-nums text-emerald-700">
                            já recebido {formatPdvCurrency(paidTotal)}
                          </p>
                        )}
                      </div>
                      <div className="shrink-0 text-right">
                        <p className="text-[11px] text-slate-500">a receber</p>
                        <p className="text-sm font-bold tabular-nums text-slate-900">
                          {formatPdvCurrency(unpaid)}
                        </p>
                      </div>
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void openPayment(table, paymentMethod)}
                        disabled={loadingSessionId === table.id}
                        className="min-w-[130px] flex-1 rounded-lg border border-violet-300 bg-white px-3 py-1.5 text-center text-sm font-semibold leading-tight text-violet-700 transition hover:bg-violet-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/40 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {loadingSessionId === table.id
                          ? "Abrindo…"
                          : "Parcial / dividir"}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleReceive(table)}
                        disabled={
                          busyId === table.id || loadingSessionId === table.id
                        }
                        className="min-w-[130px] flex-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-center text-sm font-semibold leading-tight text-white transition hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {busyId === table.id
                          ? "Fechando…"
                          : loadingSessionId === table.id
                            ? "Abrindo…"
                            : `Receber em ${paymentMethodLabel(paymentMethod)}`}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 p-4">
          <button
            type="button"
            onClick={() => void fetchTables()}
            disabled={isLoading}
            className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-600 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? "Atualizando…" : "Atualizar"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center justify-center rounded-lg bg-slate-900 px-3 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500/40 focus-visible:ring-offset-1"
          >
            Fechar
          </button>
        </footer>
      </div>
      </div>

      {paymentTarget && (
        <TablePaymentModal
          table={paymentTarget.table}
          orders={paymentTarget.session.orders}
          openTotal={paymentTarget.session.open_total}
          paidTotal={paymentTarget.session.paid_total}
          itemPayments={paymentTarget.session.item_payments ?? []}
          establishmentName={establishmentName}
          serviceFeePercent={paymentTarget.session.service_fee_percent ?? 0}
          serviceFeeTotal={paymentTarget.session.service_fee_total ?? 0}
          initialMethod={paymentTarget.initialMethod}
          busy={
            busyId === paymentTarget.table.id ||
            loadingSessionId === paymentTarget.table.id
          }
          onClose={() => setPaymentTarget(null)}
          onPaid={async (message, settled) => {
            await fetchTables();
            if (settled) {
              setPaymentTarget(null);
              onClosed(message);
            } else if (paymentTarget) {
              await refreshPaymentSession(
                paymentTarget.table,
                paymentTarget.initialMethod
              );
            }
          }}
        />
      )}
    </>
  );

}
