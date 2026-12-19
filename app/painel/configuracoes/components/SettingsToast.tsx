"use client";

import { useEffect } from "react";

/**
 * Toast de confirmação das configurações.
 *
 * Mesmo padrão visual e de comportamento do toast de `/painel/assinatura`
 * (`PainelAssinatura.tsx`): canto inferior direito no desktop, centralizado no
 * mobile, `role="status"` + `aria-live="polite"`, fecha sozinho depois de um
 * tempo e também pelo botão "×". A posição sobe um pouco (`bottom-20`) para não
 * ficar por cima da barra sticky de salvar.
 *
 * O `onDismiss` deve ser estável (`useCallback`) — ele faz parte das
 * dependências do timer; uma nova função a cada render reiniciaria a contagem.
 */
interface SettingsToastProps {
  /** Mensagem exibida (null/"" esconde o toast). */
  message: string | null;
  onDismiss: () => void;
  /** Tempo antes de fechar sozinho, em ms (padrão 8000, igual à assinatura). */
  durationMs?: number;
}

export function SettingsToast({
  message,
  onDismiss,
  durationMs = 8000,
}: SettingsToastProps) {
  useEffect(() => {
    if (!message) return;

    const timer = window.setTimeout(onDismiss, durationMs);
    return () => window.clearTimeout(timer);
  }, [durationMs, message, onDismiss]);

  if (!message) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 left-1/2 z-[60] flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-start gap-3 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 shadow-lg sm:bottom-24 sm:left-auto sm:right-6 sm:translate-x-0"
    >
      <svg
        aria-hidden="true"
        className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        viewBox="0 0 24 24"
      >
        <path d="m5 13 4 4L19 7" />
      </svg>
      <p className="min-w-0 flex-1 text-sm font-medium text-emerald-800">
        {message}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Fechar aviso"
        className="shrink-0 rounded-full px-1 text-lg leading-none text-emerald-700 transition hover:text-emerald-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
      >
        ×
      </button>
    </div>
  );
}
