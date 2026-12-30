"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_SERVICE_FEE_PERCENT,
  MAX_SERVICE_FEE_PERCENT,
  normalizeServiceFeePercent,
} from "@/lib/tableBillSplit";
import { SettingsCard } from "./components/SettingsCard";

/**
 * Card **Taxa de garçom** de `/painel/configuracoes/pagamentos`.
 *
 * Define o percentual SUGERIDO de taxa de garçom no recebimento da conta de mesa
 * (salão e PDV). Quem decide cobrar (ou não) em cada pagamento é quem opera o
 * caixa, pelo switch "Cobrar taxa de garçom" do modal de recebimento — por isso
 * este card só guarda o percentual; `0` desativa a sugestão e o switch deixa de
 * aparecer no recebimento.
 *
 * Veio da antiga tela Salão (`/painel/configuracoes/salao`, removida; a rota
 * hoje só redireciona para Pagamentos).
 *
 * Conversa com `app/api/establishment/service-fee/route.ts`:
 *  - `GET` → `{ service_fee_percent, default_service_fee_percent, migration_required }`;
 *  - `PUT` → `{ service_fee_percent }` (0–100; `0` desativa).
 *
 * O card cuida do próprio carregamento/salvamento, com botão próprio — não usa
 * a barra sticky de `/painel/configuracoes/pagamentos` (que grava apenas Pix e
 * bandeiras via `PUT /api/establishment`). A loja alvo vem por prop
 * (`selectedId`).
 */
interface ServiceFeeCardProps {
  /** Loja selecionada em `/painel/configuracoes/pagamentos` (null enquanto carrega). */
  establishmentId: string | null;
}

/** Texto do input a partir do percentual numérico (vírgula decimal). */
function percentToInput(value: number): string {
  return String(normalizeServiceFeePercent(value)).replace(".", ",");
}

/** Monta a URL do recurso com a loja (quando houver) na query string. */
function serviceFeeEndpoint(establishmentId: string | null): string {
  const base = "/api/establishment/service-fee";
  return establishmentId
    ? `${base}?establishment_id=${encodeURIComponent(establishmentId)}`
    : base;
}

export function ServiceFeeCard({ establishmentId }: ServiceFeeCardProps) {
  const [percentInput, setPercentInput] = useState(
    percentToInput(DEFAULT_SERVICE_FEE_PERCENT)
  );
  const [savedPercent, setSavedPercent] = useState(DEFAULT_SERVICE_FEE_PERCENT);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  /** Lê o percentual configurado na loja. */
  const load = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    try {
      const res = await fetch(serviceFeeEndpoint(establishmentId), {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        service_fee_percent?: number;
        default_service_fee_percent?: number;
        migration_required?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao carregar a taxa de garçom.");
      }
      const value = normalizeServiceFeePercent(
        data.service_fee_percent ??
          data.default_service_fee_percent ??
          DEFAULT_SERVICE_FEE_PERCENT
      );
      setSavedPercent(value);
      setPercentInput(percentToInput(value));
      setMigrationRequired(Boolean(data.migration_required));
    } catch (err) {
      // Sem leitura o card continua editável: o PUT grava o valor digitado.
      setPercentInput(percentToInput(DEFAULT_SERVICE_FEE_PERCENT));
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoading(false);
    }
  }, [establishmentId]);

  // Carrega uma vez por loja (chamada dentro de função assíncrona para não
  // disparar `setState` síncrono no efeito).
  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await load();
    })();
    return () => {
      active = false;
    };
  }, [load]);

  /** `PUT` — valida no cliente e grava o percentual (0 desativa). */
  const handleSave = useCallback(async (): Promise<void> => {
    setError(null);
    setFeedback(null);

    const trimmed = percentInput.trim();
    const parsed =
      trimmed === "" ? Number.NaN : Number(trimmed.replace(",", "."));
    if (
      !Number.isFinite(parsed) ||
      parsed < 0 ||
      parsed > MAX_SERVICE_FEE_PERCENT
    ) {
      setError(
        `Informe um percentual entre 0 e ${MAX_SERVICE_FEE_PERCENT} (0 desativa a taxa de garçom).`
      );
      return;
    }

    setIsSaving(true);
    try {
      const res = await fetch("/api/establishment/service-fee", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_fee_percent: parsed,
          ...(establishmentId ? { establishment_id: establishmentId } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        service_fee_percent?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao salvar a taxa de garçom.");
      }
      const saved = normalizeServiceFeePercent(
        data.service_fee_percent ?? parsed
      );
      setSavedPercent(saved);
      setPercentInput(percentToInput(saved));
      setMigrationRequired(false);
      setFeedback(
        saved > 0
          ? `Taxa de garçom salva: ${saved}% sugeridos no recebimento de mesa.`
          : "Taxa de garçom desativada: o switch deixa de aparecer no recebimento de mesa."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [establishmentId, percentInput]);

  const isBusy = isLoading || isSaving;
  const feeDisabled = savedPercent <= 0;

  return (
    <SettingsCard
      title="Taxa de garçom"
      dotClassName="bg-amber-400"
      description={
        <>
          Percentual sugerido de taxa de garçom no{" "}
          <strong>recebimento da conta de mesa</strong> (Mesas e PDV). No caixa,
          o operador decide em cada pagamento pelo switch{" "}
          <strong>Cobrar taxa de garçom</strong> — a taxa entra por fora do
          consumo e fica registrada no pagamento e no caixa.
        </>
      }
      aside={
        <span
          role="status"
          aria-live="polite"
          className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
            feeDisabled
              ? "bg-slate-100 text-slate-600"
              : "bg-amber-100 text-amber-800"
          }`}
        >
          <span aria-hidden="true">
            {isLoading ? "⏳" : feeDisabled ? "⚪" : "🟡"}
          </span>
          {isLoading
            ? "Consultando..."
            : feeDisabled
              ? "Desativada"
              : `${savedPercent}% sugeridos`}
        </span>
      }
      footer={
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={isBusy}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSaving ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/30 border-t-transparent" />
              Salvando...
            </>
          ) : (
            "Salvar taxa de garçom"
          )}
        </button>
      }
    >
      <div className="max-w-xs">
        <label
          htmlFor="service-fee-percent"
          className="mb-1.5 block text-sm font-medium text-slate-700"
        >
          Percentual (%) — 0 desativa
        </label>
        <input
          id="service-fee-percent"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={percentInput}
          onChange={(event) => {
            setPercentInput(event.target.value.replace(/[^\d.,]/g, ""));
            setError(null);
            setFeedback(null);
          }}
          placeholder="10"
          disabled={isSaving}
          className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-base text-slate-900 outline-none transition placeholder:text-sm placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40 disabled:opacity-60"
        />
      </div>

      <p className="mt-2 text-xs text-slate-500">
        Ex.: 10% sobre R$ 100,00 sugere R$ 10,00 de taxa no recebimento. O
        percentual é apenas uma sugestão: cada pagamento registra se a taxa foi
        cobrada, com qual percentual e quanto entrou.
      </p>

      {migrationRequired && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          A coluna da taxa de garçom ainda não existe no banco. Execute a
          migração{" "}
          <code className="font-mono">
            20261219000001_add_table_service_fee.sql
          </code>{" "}
          para conseguir salvar.
        </p>
      )}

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
    </SettingsCard>
  );
}
