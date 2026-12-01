"use client";

/**
 * Tela do Pix Direto no checkout.
 *
 * O BR Code é montado no navegador com a chave Pix da própria loja (sem
 * subconta ou gateway), então aqui só desenhamos o QR Code, oferecemos o
 * "Copia e Cola" e explicamos que a confirmação é feita pela loja no extrato
 * do banco — não existe webhook nem pagamento automático.
 */

import { useCallback, useEffect, useState } from "react";

import { PixQrCode } from "@/app/components/PixQrCode";
import { PIX_KEY_TYPE_LABELS, type PixBrCode } from "@/lib/pix/brcode";

interface PixDirectDialogProps {
  establishmentName: string;
  /** Total do pedido já confirmado pela API (reais). */
  total: number;
  /** BR Code pronto (payload + campos normalizados). */
  brcode: PixBrCode;
  /** Fecha a tela e segue para o acompanhamento do pedido. */
  onClose: () => void;
}

const formatBRL = (value: number) =>
  `R$ ${value.toFixed(2).replace(".", ",")}`;

export function PixDirectDialog({
  establishmentName,
  total,
  brcode,
  onClose,
}: PixDirectDialogProps) {
  const [copied, setCopied] = useState(false);

  const amount = brcode.amount ?? total;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const handleCopy = useCallback(async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(brcode.payload);
      } else {
        // Fallback para navegadores sem a Clipboard API.
        const textarea = document.createElement("textarea");
        textarea.value = brcode.payload;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 4000);
    } catch {
      setCopied(false);
    }
  }, [brcode.payload]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/70 px-4 py-6 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="pix-direct-title"
        className="customer-view-enter max-h-full w-full max-w-md overflow-y-auto rounded-2xl border border-gray-200 bg-white p-5 shadow-2xl dark:border-gray-700 dark:bg-gray-900 sm:p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-widest text-gray-400">
              {establishmentName}
            </p>
            <h2
              id="pix-direct-title"
              className="mt-1 text-lg font-black text-gray-900 dark:text-white"
            >
              Pague com Pix
            </h2>
          </div>
          <div className="text-right">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">
              Total
            </p>
            <p className="text-xl font-black tabular-nums text-gray-900 dark:text-white">
              {formatBRL(amount)}
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-col gap-4">
          <div className="mx-auto rounded-2xl border border-gray-200 bg-white p-3 dark:border-gray-700">
            <PixQrCode
              payload={brcode.payload}
              size={224}
              title={`QR Code Pix de ${brcode.merchantName}`}
            />
          </div>

          <div className="text-center text-xs leading-relaxed text-gray-500 dark:text-gray-400">
            Recebedor:{" "}
            <span className="font-semibold text-gray-900 dark:text-white">
              {brcode.merchantName}
            </span>
            {" · "}
            {PIX_KEY_TYPE_LABELS[brcode.keyType]}
            {" · "}
            <span className="break-all font-mono text-[11px] text-gray-600 dark:text-gray-300">
              {brcode.key}
            </span>
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300 dark:focus:ring-yellow-400 dark:focus:ring-offset-gray-900"
          >
            {copied ? "Copiado! ✓" : "Copiar Pix Copia e Cola"}
          </button>

          <label className="block">
            <span className="sr-only">Pix Copia e Cola</span>
            <textarea
              readOnly
              value={brcode.payload}
              rows={3}
              onFocus={(event) => event.currentTarget.select()}
              className="w-full resize-none rounded-xl border border-gray-200 bg-gray-50 p-3 font-mono text-[11px] leading-relaxed text-gray-600 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-300 dark:focus:ring-yellow-400"
            />
          </label>

          <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
            O valor cai direto na conta da loja. A confirmação é feita por ela no
            extrato do banco — mantenha o comprovante à mão e aguarde o pedido
            mudar para <strong>Em preparo</strong>.
          </p>

          <button
            type="button"
            onClick={onClose}
            className="w-full text-center text-sm font-semibold text-gray-500 underline dark:text-gray-400"
          >
            Já paguei, acompanhar pedido
          </button>
        </div>
      </div>
    </div>
  );
}
