"use client";

import { useEffect, useId, useRef, useState } from "react";

/**
 * Confirmação de desconexão de uma integração (`/painel/integracoes`).
 *
 * Usado pelos cards **Sistema de entregas** (webhook) e **Open Delivery** para
 * evitar clique acidental: a ação é destrutiva (a URL/credenciais e o segredo
 * atuais deixam de valer na hora), mas não apaga pedidos nem o histórico.
 *
 * A chamada de rede fica com o card (`onConfirm`); o modal só exibe o estado de
 * envio e a mensagem de erro devolvida pela API. Fecha com ESC, com clique no
 * fundo escuro e pelo botão secundário; o foco inicial vai para o botão que
 * **não** desconecta.
 */

interface DisconnectIntegrationModalProps {
  /** Nome da integração exibido na confirmação (ex.: "Sistema de entregas"). */
  integrationName: string;
  /** Fecha o modal sem desconectar. */
  onCancel: () => void;
  /**
   * Executa a desconexão (`DELETE` na rota da integração). Deve rejeitar com
   * `Error` em caso de falha para que a mensagem apareça dentro do próprio modal.
   */
  onConfirm: () => Promise<void>;
}

export function DisconnectIntegrationModal({
  integrationName,
  onCancel,
  onConfirm,
}: DisconnectIntegrationModalProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  // Trava o scroll do fundo, fecha com ESC e deixa o foco no botão seguro
  // (mesmo padrão dos demais modais do painel).
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSubmitting) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    cancelButtonRef.current?.focus();

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onCancel, isSubmitting]);

  const handleConfirm = async () => {
    if (isSubmitting) return;

    setIsSubmitting(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível desconectar a integração. Tente novamente."
      );
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 p-4 backdrop-blur-sm sm:items-center"
      onClick={() => {
        if (!isSubmitting) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-red-200 bg-white shadow-xl"
      >
        <div className="px-5 py-5">
          <h2 id={titleId} className="text-lg font-bold text-slate-900">
            Desconectar integração
          </h2>

          <p className="mt-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
            {integrationName}
          </p>

          <p className="mt-2 text-sm text-slate-600">
            Tem certeza que deseja desconectar esta integração? A URL e o segredo
            de assinatura atuais serão invalidados e os pedidos deixarão de ser
            enviados automaticamente.
          </p>

          <p className="mt-2 text-sm text-slate-600">
            O cardápio e os pedidos existentes não serão afetados.
          </p>

          {error && (
            <p
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-600"
            >
              {error}
            </p>
          )}
        </div>

        <div className="flex flex-col-reverse items-stretch gap-3 border-t border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-end">
          <button
            ref={cancelButtonRef}
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-400/50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Manter integração
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={isSubmitting}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-red-500 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-red-600 focus:outline-none focus:ring-2 focus:ring-red-400/60 disabled:cursor-not-allowed disabled:opacity-70"
          >
            {isSubmitting ? "Desconectando..." : "Desconectar integração"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default DisconnectIntegrationModal;
