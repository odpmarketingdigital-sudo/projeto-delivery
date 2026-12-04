"use client";

import { useCallback, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  normalizeWaiterPinInput,
  waiterPinValidationError,
  WAITER_HOME_PATH,
  WAITER_PIN_MAX_LENGTH,
} from "@/lib/waiterMode";

/**
 * Tela do MODO GARÇOM (`/painel/garcom`).
 *
 * Pede o PIN do responsável e alterna entre:
 *  - **entrar**: restringe o painel ao salão (`/painel/mesas`) até o fim do
 *    turno ou até alguém sair do modo com o PIN;
 *  - **sair**: devolve o painel completo (cardápio, configurações, assinatura).
 *
 * A validação acontece em `POST /api/waiter/session`, que grava/apaga o cookie
 * httpOnly lido pelo middleware. Depois do sucesso a página é re-renderizada
 * (`router.refresh`) para o guard e a sidebar refletirem o novo modo.
 */
export function WaiterGate({ isWaiterMode }: { isWaiterMode: boolean }) {
  const router = useRouter();

  const [pin, setPin] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const action = isWaiterMode ? "exit" : "enter";

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();

      const normalized = normalizeWaiterPinInput(pin);
      const validation = waiterPinValidationError(normalized);
      if (validation) {
        setError(validation);
        setFeedback(null);
        return;
      }

      setIsSubmitting(true);
      setError(null);
      setFeedback(null);
      try {
        const res = await fetch("/api/waiter/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, pin: normalized }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          message?: string;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao validar o PIN.");
        }

        setPin("");
        setFeedback(
          data.message ??
            (isWaiterMode ? "Modo garçom encerrado." : "Modo garçom ativado.")
        );
        // O cookie mudou no servidor: `refresh` refaz a renderização (guard e
        // sidebar releem o modo) e `replace` leva ao destino correto.
        router.refresh();
        router.replace(isWaiterMode ? "/painel" : WAITER_HOME_PATH);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        setIsSubmitting(false);
      }
    },
    [action, isWaiterMode, pin, router]
  );

  return (
    <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-4 p-4 sm:p-6">
      <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="text-xl">
            🍽️
          </span>
          <h1 className="text-lg font-bold text-slate-900">Modo garçom</h1>
        </div>

        <p className="mt-2 text-sm leading-relaxed text-slate-600">
          No modo garçom o painel fica restrito ao salão: mesas, comanda, pedido
          no balcão, quitação e fechamento de conta com impressão na bobina.
          Cardápio, clientes, configurações e assinatura ficam bloqueados.
        </p>

        {isWaiterMode ? (
          <p className="mt-3 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-700">
            Este aparelho está no modo garçom. Informe o PIN do responsável para
            devolver o painel completo.
          </p>
        ) : (
          <p className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Entregue o aparelho ao garçom depois de ativar o modo. A sessão
            expira sozinha em 12 horas.
          </p>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <div>
            <label
              htmlFor="waiter-pin"
              className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
            >
              PIN do modo garçom
            </label>
            <input
              id="waiter-pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={WAITER_PIN_MAX_LENGTH}
              value={pin}
              onChange={(event) => {
                setPin(event.target.value.replace(/\D/g, ""));
                setError(null);
              }}
              placeholder="••••"
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-center text-lg font-bold tracking-[0.4em] text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40"
            />
          </div>

          <button
            type="submit"
            disabled={isSubmitting || pin.length === 0}
            className="w-full rounded-xl bg-yellow-400 px-4 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSubmitting
              ? "Validando…"
              : isWaiterMode
                ? "Sair do modo garçom"
                : "Entrar no modo garçom"}
          </button>
        </form>

        {error && (
          <p
            role="alert"
            className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {error}
          </p>
        )}
        {feedback && (
          <p className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700">
            {feedback}
          </p>
        )}

        <div className="mt-4 border-t border-slate-100 pt-3">
          <Link
            href={WAITER_HOME_PATH}
            className="inline-flex w-full items-center justify-center rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100"
          >
            Ir para as mesas
          </Link>
        </div>
      </section>

      <p className="text-center text-xs text-slate-500">
        O PIN é definido pelo responsável da loja em Configurações › Modo garçom.
      </p>
    </main>
  );
}
