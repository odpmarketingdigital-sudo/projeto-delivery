"use client";

import { useRef } from "react";
import {
  ACCEPT_ATTR,
  IMAGE_PRESETS,
  type PreviewState,
  type StoreImageField,
} from "./useStoreImages";

/**
 * Card de uma imagem da vitrine (**logo** ou **banner**) da página
 * `/painel/configuracoes/loja`.
 *
 * Markup e estados herdados do `/painel/configuracoes` monolítico: prévia da
 * imagem nova (com selo "Novo · não salvo") ou da já salva (selo "Atual"),
 * indicadores de processamento (canvas) e de envio (Storage), estado vazio com
 * ícone discreto e área de upload com input nativo `sr-only` acionado por ref.
 */

/** Formata o tamanho do arquivo para exibição junto ao nome. */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} MB`;
}

interface StoreImageCardProps {
  field: StoreImageField;
  /** Título do card (ex.: "Logo do estabelecimento"). */
  label: string;
  /** Proporção/medida exibida no estado vazio e na área de upload. */
  hint: string;
  /** Texto do estado vazio (quando não há imagem salva nem prévia). */
  emptyText: string;
  /** Estado atual do campo (prévia/upload). */
  state: PreviewState;
  /** URL já salva no banco (fallback quando não há prévia local). */
  currentUrl: string | null;
  /** Sem loja selecionada/salvando: trava os botões de upload. */
  disabled?: boolean;
  onSelectFile: (field: StoreImageField, file: File) => void;
  onClear: (field: StoreImageField) => void;
}

export function StoreImageCard({
  field,
  label,
  hint,
  emptyText,
  state,
  currentUrl,
  disabled = false,
  onSelectFile,
  onClear,
}: StoreImageCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isUploading = state.status === "uploading";
  const isProcessing = state.status === "processing";
  // Enquanto o canvas trabalha ou o arquivo sobe, o card fica travado.
  const isBusy = isUploading || isProcessing;
  const preset = IMAGE_PRESETS[field];
  // "Alterar imagem" quando já existe imagem salva ou prévia local.
  const hasImage = Boolean(state.previewUrl ?? currentUrl);
  const previewSrc = state.previewUrl ?? currentUrl ?? null;
  const hasNewPreview = Boolean(state.previewUrl);

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-yellow-400"
        />
        <h2 className="font-semibold text-slate-900">{label}</h2>
      </div>

      <div className="relative mt-4 h-44 w-full overflow-hidden rounded-xl border border-slate-200 bg-white">
        {/*
         * Três estados: processando no canvas (indicador dedicado), prévia
         * (arquivo novo tem prioridade sobre a imagem salva) e estado vazio.
         */}
        {isProcessing ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-slate-50 px-4 text-center">
            <span
              aria-hidden="true"
              className="h-6 w-6 animate-spin rounded-full border-2 border-amber-400 border-t-transparent"
            />
            <p
              role="status"
              aria-live="polite"
              className="text-xs font-medium text-slate-700"
            >
              Processando imagem...
            </p>
            <p className="text-[11px] leading-relaxed text-slate-500">
              Recortando em {preset.width} × {preset.height} px e convertendo
              para WebP
            </p>
          </div>
        ) : previewSrc ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewSrc}
              alt={hasNewPreview ? `Prévia de ${label}` : label}
              className="h-full w-full object-contain"
            />
            {hasNewPreview ? (
              <div className="absolute right-2 top-2 flex items-center gap-1.5 rounded-full bg-yellow-400 px-2.5 py-1 text-[11px] font-semibold text-slate-950 shadow-md">
                <span className="h-1.5 w-1.5 rounded-full bg-white" />
                Novo · não salvo
              </div>
            ) : (
              <div className="absolute right-2 top-2 flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-slate-900 ring-1 ring-white/10">
                <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
                Atual
              </div>
            )}
            {isUploading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-50/95">
                <span
                  aria-hidden="true"
                  className="h-6 w-6 animate-spin rounded-full border-2 border-amber-400 border-t-transparent"
                />
                <p className="text-[11px] font-medium text-slate-600">
                  Enviando imagem...
                </p>
              </div>
            )}
          </>
        ) : (
          /* Estado vazio elegante: ícone discreto + texto auxiliar. */
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center">
            <span className="rounded-xl border border-dashed border-slate-300 bg-white p-3">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth={1.5}
                stroke="currentColor"
                aria-hidden="true"
                className="h-6 w-6 text-slate-500"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="m2.25 15.75 5.159-5.159a2.25 2.25 0 0 1 3.182 0l5.159 5.159m-1.5-1.5 1.409-1.409a2.25 2.25 0 0 1 3.182 0l2.909 2.909m-18 3.75h16.5a1.5 1.5 0 0 0 1.5-1.5V6a1.5 1.5 0 0 0-1.5-1.5H3.75A1.5 1.5 0 0 0 2.25 6v12a1.5 1.5 0 0 0 1.5 1.5Zm10.5-11.25h.008v.008h-.008V8.25Zm.375 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Z"
                />
              </svg>
            </span>
            <p className="text-sm font-medium text-slate-500">{emptyText}</p>
            <p className="text-xs text-slate-500">{hint}</p>
          </div>
        )}
      </div>

      {/*
       * Área de upload: o input nativo fica `sr-only` (funcional e acessível) e
       * é acionado pelo botão customizado via ref.
       */}
      <div className="mt-4">
        <div className="flex flex-col gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-3 transition hover:border-amber-400 hover:bg-amber-50/40 focus-within:border-amber-400 focus-within:bg-amber-50/40 focus-within:ring-2 focus-within:ring-amber-100 sm:flex-row sm:items-center">
          <input
            ref={fileInputRef}
            id={`upload-${field}`}
            type="file"
            accept={ACCEPT_ATTR}
            aria-label={`Selecionar imagem para ${label.toLowerCase()}`}
            tabIndex={-1}
            disabled={isBusy || disabled}
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Zera o input para permitir reselecionar o mesmo arquivo.
              event.target.value = "";
              if (file) onSelectFile(field, file);
            }}
            className="sr-only"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isBusy || disabled}
            aria-busy={isBusy}
            className="inline-flex w-full shrink-0 items-center justify-center gap-2 rounded-xl bg-yellow-400 px-4 py-2.5 text-sm font-bold text-slate-950 shadow-sm shadow-yellow-400/30 transition hover:bg-yellow-300 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
          >
            {isBusy ? (
              <span
                aria-hidden="true"
                className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/25 border-t-slate-900"
              />
            ) : (
              /* Ícone de upload (traço, no estilo Lucide `Upload`). */
              <svg
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                viewBox="0 0 24 24"
                className="h-4 w-4"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4 15.5v2.25A2.25 2.25 0 0 0 6.25 20h11.5A2.25 2.25 0 0 0 20 17.75V15.5"
                />
              </svg>
            )}
            {isProcessing
              ? "Processando..."
              : isUploading
                ? "Enviando..."
                : hasImage
                  ? "Alterar imagem"
                  : "Selecionar imagem"}
          </button>

          <div className="min-w-0 sm:flex-1">
            {state.fileName ? (
              <div className="min-w-0 space-y-1">
                <p
                  className="flex min-w-0 items-center gap-1.5 text-xs"
                  title={state.fileName}
                >
                  <svg
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    viewBox="0 0 24 24"
                    className="h-4 w-4 shrink-0 text-slate-400"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M14 3v4a1 1 0 0 0 1 1h4M15 3H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7l-3-4Z"
                    />
                  </svg>
                  <span className="min-w-0 truncate font-medium text-slate-700">
                    {state.fileName}
                  </span>
                  {typeof state.fileSize === "number" && (
                    <span className="shrink-0 text-slate-500">
                      · {formatFileSize(state.fileSize)}
                    </span>
                  )}
                </p>
                {/* Resultado do canvas: proporção final + ganho de peso. */}
                {state.status === "processing" ? (
                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Processando imagem...
                  </p>
                ) : (
                  typeof state.width === "number" &&
                  typeof state.height === "number" && (
                    <p className="text-[11px] leading-relaxed text-slate-500">
                      Otimizada · {state.width} × {state.height} px · WebP 85%
                      {typeof state.originalSize === "number" &&
                      state.originalSize > 0 &&
                      typeof state.fileSize === "number" &&
                      state.fileSize < state.originalSize
                        ? ` · ${formatFileSize(state.originalSize)} → ${formatFileSize(state.fileSize)}`
                        : ""}
                    </p>
                  )
                )}
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-slate-500">
                {hint} · PNG, JPG ou WebP · até 20 MB · recorte e conversão para
                WebP automáticos
              </p>
            )}
          </div>
        </div>

        {state.error && (
          <p className="mt-1.5 text-xs text-red-600">{state.error}</p>
        )}
        {state.status === "stored" && state.url && (
          <p className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-green-600">
            <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
            Pronto. Clique em{" "}
            <button
              type="button"
              className="font-semibold text-amber-600 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              onClick={() => onClear(field)}
            >
              retirar
            </button>{" "}
            e salvar.
          </p>
        )}
      </div>
    </section>
  );
}

