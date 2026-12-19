"use client";

import { SettingsFeedback } from "./SettingsFeedback";

/**
 * Barra **sticky** de salvamento das páginas de configurações.
 *
 * Fica fixa no rodapé da área de conteúdo enquanto a página rola (`sticky
 * bottom-0`), então o botão de salvar nunca some embaixo de formulários longos
 * (entrega, pagamentos). Mostra o estado das alterações à esquerda ("Tudo
 * salvo" / "Alterações não salvas" / "Salvando alterações...") e concentra
 * erro/aviso devolvidos pela validação ou pela API.
 *
 * Deve ser renderizada **fora** do `<main>` (que tem `overflow-x-hidden` e,
 * por isso, quebraria o `sticky`): o último filho do wrapper
 * `<div className="flex flex-1 flex-col">` da página, logo após o `</main>`.
 */
interface SettingsSaveBarProps {
  /** Texto do botão principal (ex.: "Salvar alterações"). */
  label: string;
  /** Existe alteração local ainda não persistida? */
  isDirty: boolean;
  /** Requisição de salvamento em andamento. */
  isSaving: boolean;
  /** Habilita o botão (padrão `true`); use `false` sem loja selecionada. */
  canSave?: boolean;
  onSave: () => void;
  /** Erro de validação/salvamento exibido acima do botão. */
  error?: string | null;
  /** Aviso não-crítico devolvido pela API (ex.: coluna pendente de migração). */
  warning?: string | null;
}

export function SettingsSaveBar({
  label,
  isDirty,
  isSaving,
  canSave = true,
  onSave,
  error,
  warning,
}: SettingsSaveBarProps) {
  const statusLabel = isSaving
    ? "Salvando alterações..."
    : isDirty
      ? "Alterações não salvas"
      : "Tudo salvo";

  return (
    <div className="sticky bottom-0 z-20 border-t border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto w-full max-w-7xl px-4 py-3 sm:px-6 lg:px-8">
        <SettingsFeedback error={error} warning={warning} className="mb-2" />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <p
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 text-xs font-medium text-slate-600"
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 rounded-full ${
                isSaving
                  ? "animate-pulse bg-amber-400"
                  : isDirty
                    ? "bg-amber-400"
                    : "bg-emerald-400"
              }`}
            />
            {statusLabel}
          </p>

          <button
            type="button"
            onClick={onSave}
            disabled={isSaving || !canSave}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-yellow-400 px-5 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSaving ? (
              <>
                <span
                  aria-hidden="true"
                  className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/30 border-t-transparent"
                />
                Salvando...
              </>
            ) : (
              label
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
