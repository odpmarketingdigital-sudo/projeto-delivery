"use client";

import { useId, type ReactNode } from "react";
import { SwitchToggle } from "../../components/SwitchToggle";

/**
 * Linha de configuração com um interruptor (`role="switch"`).
 *
 * Extrai o padrão que já existia no card do **Pix Direto**: caixa cinza
 * arredondada com título + descrição à esquerda e o interruptor
 * "Ativar/Desativar …" à direita. O estado visual (`aria-checked`) reflete o
 * valor **local** — a gravação acontece no botão de salvar da página, como nas
 * demais seções.
 *
 * O trilho e o texto de estado são separados por `SwitchToggle`: o texto fica
 * fora da cápsula do trilho (não é coberto pelo thumb ao ligar).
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
  /** Nome do recurso no texto de estado: "Pix Direto" vira "Ativar/Desativar Pix Direto". */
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

      <SwitchToggle
        checked={checked}
        onChange={onChange}
        labelledBy={titleId}
        disabled={disabled}
        label={checked ? `Desativar ${switchLabel}` : `Ativar ${switchLabel}`}
        className="text-sm"
      />
    </div>
  );
}
