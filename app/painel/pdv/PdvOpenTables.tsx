"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  IN_STORE_PAYMENT_OPTIONS,
  normalizeInStorePaymentMethod,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import { formatPdvCurrency } from "@/lib/pdv";
import type { RestaurantTable } from "@/lib/types";

/**
 * “Mesas em aberto” do PDV de balcão.
 *
 * O caixa costuma ser quem recebe a conta do salão no fim do turno: em vez de
 * obrigar o operador a abrir `/painel/mesas`, este modal lista as mesas com
 * sessão aberta e fecha a conta na forma escolhida aqui.
 *
 * O fechamento é o MESMO de `/painel/mesas`: `PUT /api/tables { action:
 * "close", payment_method }`. Quem quita os pedidos é a API — e ela também
 * lança a venda na gaveta do turno aberto (best-effort, `cash_movements`);
 * sem caixa aberto a mesa fecha igual, só não movimenta a gaveta.
 */

/** Props do modal. */
export interface PdvOpenTablesModalProps {
  /** Loja dona das mesas. */
  establishmentId: string;
  /** Fecha o modal. */
  onClose: () => void;
  /**
   * Chamado depois de liberar uma mesa: o pai mostra o aviso e atualiza o
   * resumo do caixa (a venda pode ter entrado na gaveta).
   */
  onClosed: (message: string) => void;
}

export function PdvOpenTablesModal({
  establishmentId,
  onClose,
  onClosed,
}: PdvOpenTablesModalProps) {
  const [tables, setTables] = useState<RestaurantTable[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] =
    useState<InStorePaymentMethod>("dinheiro");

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

  return (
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
            <h3 className="text-base font-semibold text-slate-900">
              Mesas em aberto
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
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition focus:border-slate-500"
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
                        <p className="text-sm font-semibold text-slate-900">
                          {table.label}
                          {table.status === "fechando" && (
                            <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                              conta pedida
                            </span>
                          )}
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {Number(table.open_orders) || 0} pedido(s) · consumo{" "}
                          {formatPdvCurrency(openTotal)}
                        </p>
                        {paidTotal > 0 && (
                          <p className="text-[11px] text-emerald-700">
                            já recebido {formatPdvCurrency(paidTotal)}
                          </p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="text-[11px] text-slate-500">a receber</p>
                        <p className="text-sm font-bold text-slate-900">
                          {formatPdvCurrency(unpaid)}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCloseTable(table)}
                      disabled={busyId === table.id}
                      className="mt-2 w-full rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {busyId === table.id
                        ? "Fechando…"
                        : `Receber em ${paymentMethodLabel(paymentMethod)}`}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

        </div>

        <footer className="flex justify-between gap-2 border-t border-slate-200 p-4">
          <button
            type="button"
            onClick={() => void fetchTables()}
            disabled={isLoading}
            className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isLoading ? "Atualizando…" : "Atualizar"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-slate-800"
          >
            Fechar
          </button>
        </footer>
      </div>
    </div>
  );

}
