"use client";

import { useId, type ReactNode } from "react";

/**
 * Linha de configuração com um interruptor (`role="switch"`).
 *
 * Extrai o padrão que já existia no card do **Pix Direto**: caixa cinza
 * arredondada com título + descrição à esquerda e o botão "Ativar/Desativar …"
 * à direita. O estado visual (`aria-checked`) reflete o valor **local** — a
 * gravação acontece no botão de salvar da página, como nas demais seções.
 */
interface SettingsSwitchRowProps {
  /** Título da linha (também é o nome acessível do interruptor). */
  title: string;
  /** Texto auxiliar exibido abaixo do título. */
  description?: ReactNode;
  /** Estado atual do interruptor (controlado). */
  checked: boolean;
  /** Chamado com o próximo valor (`!checked`) ao clicar. */
  onChange: (next: boolean) => void;
  /** Nome do recurso no botão: "Pix Direto" vira "Ativar/Desativar Pix Direto". */
  switchLabel: string;
  /** Desabilita o interruptor (ex.: sem loja selecionada ou salvando). */
  disabled?: boolean;
}

export function SettingsSwitchRow({
  title,
  description,
  checked,
  onChange,
  switchLabel,
  disabled = false,
}: SettingsSwitchRowProps) {
  const titleId = useId();

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
      <div className="min-w-0">
        <p id={titleId} className="text-sm font-medium text-slate-900">
          {title}
        </p>
        {description && (
          <p className="mt-0.5 text-xs text-slate-600">{description}</p>
        )}
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={titleId}
        onClick={() => onChange(!checked)}
        disabled={disabled}
        className="inline-flex shrink-0 items-center gap-2 rounded-full bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 shadow-sm ring-1 ring-slate-200 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span
          aria-hidden="true"
          className={`relative h-5 w-10 rounded-full transition ${
            checked ? "bg-emerald-500" : "bg-slate-300"
          }`}
        >
          <span
            className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition ${
              checked ? "translate-x-5" : "translate-x-0.5"
            }`}
          />
        </span>
        {checked ? `Desativar ${switchLabel}` : `Ativar ${switchLabel}`}
      </button>
    </div>
  );
}
