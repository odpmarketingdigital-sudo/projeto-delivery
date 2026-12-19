"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  normalizeWaiterPinInput,
  waiterPinValidationError,
  WAITER_GATE_PATH,
  WAITER_PIN_MAX_LENGTH,
  WAITER_PIN_MIN_LENGTH,
} from "@/lib/waiterMode";

/**
 * Card **Modo garçom** de `/painel/configuracoes/salao`.
 *
 * O dono define aqui um PIN de 4 a 6 dígitos. Esse PIN é o que libera o
 * aparelho do salão em `/painel/garcom`: enquanto o cookie do modo garçom
 * existir, o painel fica restrito a `/painel/mesas` e o menu lateral encolhe
 * (a trava real é do middleware + guard, ver `lib/waiterMode.ts`).
 *
 * Conversa com `app/api/establishment/waiter-pin/route.ts`:
 *  - `GET`    → `{ configured }` (o PIN nunca volta do servidor);
 *  - `PUT`    → cadastra/troca o PIN (hash scrypt gravado pela API);
 *  - `DELETE` → remove o PIN e desliga a entrada no modo garçom.
 *
 * A loja alvo vem por prop (`selectedId` da tela de configurações) e só é
 * enviada quando existe — o dono de uma única loja não precisa informar nada.
 */
interface WaiterModeCardProps {
  /** Loja selecionada em `/painel/configuracoes/salao` (null enquanto carrega). */
  establishmentId: string | null;
}

/** Estados possíveis do PIN da loja. */
type PinStatus = "loading" | "configured" | "missing";

/** Monta a URL do recurso com a loja (quando houver) na query string. */
function pinEndpoint(establishmentId: string | null): string {
  const base = "/api/establishment/waiter-pin";
  return establishmentId
    ? `${base}?establishment_id=${encodeURIComponent(establishmentId)}`
    : base;
}

export function WaiterModeCard({ establishmentId }: WaiterModeCardProps) {
  const [status, setStatus] = useState<PinStatus>("loading");
  const [pin, setPin] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  /** Lê do servidor se a loja já tem PIN cadastrado. */
  const loadStatus = useCallback(async (): Promise<void> => {
    setStatus("loading");
    try {
      const res = await fetch(pinEndpoint(establishmentId), {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        configured?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao consultar o PIN.");
      setStatus(data.configured ? "configured" : "missing");
    } catch (err) {
      // Sem PIN legível o card continua utilizável: o PUT cadastra do zero.
      setStatus("missing");
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    }
  }, [establishmentId]);

  // Carrega o estado do PIN uma vez por loja. A chamada fica dentro de uma
  // função assíncrona para não disparar `setState` de forma síncrona no corpo do
  // efeito (regra `react-hooks/set-state-in-effect`), mesmo padrão usado em
  // `app/painel/mesas/PainelMesas.tsx`.
  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await loadStatus();
    })();
    return () => {
      active = false;
    };
  }, [loadStatus]);

  /** `PUT` — valida no cliente e delega o hash para a API. */
  const handleSave = useCallback(async (): Promise<void> => {
    const normalized = normalizeWaiterPinInput(pin);
    const validation = waiterPinValidationError(normalized);
    if (validation) {
      setError(validation);
      setFeedback(null);
      return;
    }
    if (normalized !== normalizeWaiterPinInput(confirmation)) {
      setError("A confirmação não confere com o PIN informado.");
      setFeedback(null);
      return;
    }

    setIsSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/establishment/waiter-pin", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pin: normalized,
          ...(establishmentId ? { establishment_id: establishmentId } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        configured?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao salvar o PIN.");

      setStatus("configured");
      setPin("");
      setConfirmation("");
      setFeedback(
        "PIN salvo. No aparelho do salão, abra o Modo garçom e digite este PIN."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [confirmation, establishmentId, pin]);

  /** `DELETE` — remove o PIN (o modo garçom deixa de poder ser ativado). */
  const handleRemove = useCallback(async (): Promise<void> => {
    const confirmed = window.confirm(
      "Remover o PIN do modo garçom? Quem já estiver no salão continua no modo restrito até sair com o PIN atual — sem PIN cadastrado ninguém entra no modo."
    );
    if (!confirmed) return;

    setIsRemoving(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch(pinEndpoint(establishmentId), {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as {
        configured?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao remover o PIN.");

      setStatus("missing");
      setPin("");
      setConfirmation("");
      setFeedback("PIN removido. O modo garçom está desativado neste momento.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsRemoving(false);
    }
  }, [establishmentId]);

  const isBusy = isSaving || isRemoving;
  const canSubmit =
    !isBusy && pin.length >= WAITER_PIN_MIN_LENGTH && confirmation.length > 0;

  return (
    <section
      aria-labelledby="waiter-mode-title"
      className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="mt-1.5 h-2.5 w-2.5 rounded-full bg-amber-400" />
        <h2 id="waiter-mode-title" className="font-semibold text-slate-900">
          Modo garçom
        </h2>
        <span
          role="status"
          aria-live="polite"
          className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
            status === "configured"
              ? "bg-emerald-100 text-emerald-700"
              : "bg-slate-100 text-slate-600"
          }`}
        >
          <span aria-hidden="true">
            {status === "loading" ? "⏳" : status === "configured" ? "🟢" : "⚪"}
          </span>
          {status === "loading"
            ? "Consultando..."
            : status === "configured"
              ? "PIN cadastrado"
              : "Sem PIN"}
        </span>
      </div>

      <p className="mt-1.5 text-xs text-slate-600">
        Entregue o aparelho do salão ao garçom com o painel restrito a{" "}
        <strong>mesas, comanda e fechamento de conta</strong>. Cardápio,
        clientes, configurações e assinatura ficam bloqueados até alguém sair do
        modo com este PIN.
      </p>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label
            htmlFor="waiter-pin-new"
            className="mb-1.5 block text-sm font-medium text-slate-700"
          >
            {status === "configured" ? "Novo PIN" : "PIN"}
          </label>
          <input
            id="waiter-pin-new"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={WAITER_PIN_MAX_LENGTH}
            value={pin}
            onChange={(event) => {
              setPin(event.target.value.replace(/\D/g, ""));
              setError(null);
              setFeedback(null);
            }}
            placeholder={`${WAITER_PIN_MIN_LENGTH} a ${WAITER_PIN_MAX_LENGTH} dígitos`}
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-base tracking-widest text-slate-900 outline-none transition placeholder:text-sm placeholder:tracking-normal placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40"
          />
        </div>
        <div>
          <label
            htmlFor="waiter-pin-confirmation"
            className="mb-1.5 block text-sm font-medium text-slate-700"
          >
            Confirmar PIN
          </label>
          <input
            id="waiter-pin-confirmation"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={WAITER_PIN_MAX_LENGTH}
            value={confirmation}
            onChange={(event) => {
              setConfirmation(event.target.value.replace(/\D/g, ""));
              setError(null);
              setFeedback(null);
            }}
            placeholder="Repita o PIN"
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-base tracking-widest text-slate-900 outline-none transition placeholder:text-sm placeholder:tracking-normal placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40"
          />
        </div>
      </div>

      <p className="mt-2 text-xs text-slate-500">
        O PIN é gravado apenas como hash — nem o painel nem o suporte conseguem
        lê-lo. Esqueceu? Cadastre um novo.
      </p>


      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {error}
        </p>
      )}
      {feedback && (
        <p className="mt-3 flex items-center gap-2 text-sm text-green-600">
          <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
          {feedback}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <Link
          href={WAITER_GATE_PATH}
          className="text-xs font-semibold text-slate-600 underline-offset-2 hover:text-slate-800 hover:underline"
        >
          Abrir a tela do modo garçom
        </Link>
        <div className="flex items-center gap-2">
          {status === "configured" && (
            <button
              type="button"
              onClick={() => void handleRemove()}
              disabled={isBusy}
              className="inline-flex items-center justify-center rounded-xl border border-red-200 px-4 py-2.5 text-sm font-semibold text-red-600 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-300 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isRemoving ? "Removendo..." : "Remover PIN"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!canSubmit}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSaving ? (
              <>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/30 border-t-transparent" />
                Salvando...
              </>
            ) : status === "configured" ? (
              "Trocar PIN"
            ) : (
              "Cadastrar PIN"
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
