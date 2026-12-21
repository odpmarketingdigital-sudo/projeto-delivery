"use client";

import type { ReactNode } from "react";

/**
 * Interruptor on/off (`role="switch"`) com o estado escrito FORA do trilho.
 *
 * Estrutura fixa: um trilho de tamanho fixo (`h-6 w-11 shrink-0`) contendo
 * APENAS o thumb branco (`h-5 w-5`, posicionado em absoluto) e, como irmão, o
 * texto de estado (`whitespace-nowrap shrink-0`). O texto nunca fica dentro da
 * cápsula do trilho, então o thumb ao deslizar não passa por cima do rótulo.
 *
 * O botão inteiro é `shrink-0` (em flex rows nunca é esmagado nem vaza borda),
 * não tem cápsula/borda permanente colada no thumb e o foco visível usa apenas
 * `focus-visible:ring-*` (teclado), sem anel âmbar preso ao clique.
 */
interface SwitchToggleProps {
  /** Estado atual (controlado). */
  checked: boolean;
  /** Chamado com o próximo valor (`!checked`) ao clicar. */
  onChange: (next: boolean) => void;
  /** Texto de estado exibido ao lado do trilho (ex.: "Sim"/"Não"). */
  label: ReactNode;
  /** Id do título visível que nomeia o interruptor (recomendado). */
  labelledBy?: string;
  /** Nome acessível alternativo quando não há título visível. */
  ariaLabel?: string;
  /** Desabilita o interruptor (ex.: sem loja selecionada ou salvando). */
  disabled?: boolean;
  /** Classes extras do botão (cor/tamanho do texto, por exemplo). */
  className?: string;
}

export function SwitchToggle({
  checked,
  onChange,
  label,
  labelledBy,
  ariaLabel,
  disabled = false,
  className = "",
}: SwitchToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : ariaLabel}
      onClick={() => onChange(!checked)}
      disabled={disabled}
      className={`inline-flex shrink-0 items-center gap-2 rounded-full px-1 py-1 font-semibold text-slate-700 transition hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
    >
      <span
        aria-hidden="true"
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
          checked ? "bg-emerald-500" : "bg-slate-300"
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
            checked ? "translate-x-5" : "translate-x-0"
          }`}
        />
      </span>
      <span className="shrink-0 whitespace-nowrap">{label}</span>
    </button>
  );
}
