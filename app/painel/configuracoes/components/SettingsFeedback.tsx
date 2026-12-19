"use client";

/**
 * Mensagens de retorno das configurações, com o mesmo visual usado nas seções
 * do antigo `/painel/configuracoes`:
 *
 *  - `error`   → texto vermelho (`role="alert"`, lido assim que aparece);
 *  - `success` → texto verde com bolinha (`role="status"`, educado);
 *  - `warning` → faixa amarela para avisos não-críticos da API (coluna ainda
 *    não migrada, por exemplo).
 *
 * Não renderiza nada quando não há mensagem — pode ser usado direto na barra de
 * salvar sem ocupar espaço.
 */
interface SettingsFeedbackProps {
  error?: string | null;
  success?: string | null;
  warning?: string | null;
  className?: string;
}

export function SettingsFeedback({
  error,
  success,
  warning,
  className = "",
}: SettingsFeedbackProps) {
  if (!error && !success && !warning) return null;

  return (
    <div className={`space-y-1.5 ${className}`}>
      {error && (
        <p role="alert" className="text-sm font-medium text-red-600">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="flex items-center gap-2 text-sm text-green-600">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-green-400"
          />
          {success}
        </p>
      )}
      {warning && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-700">
          {warning}
        </p>
      )}
    </div>
  );
}
