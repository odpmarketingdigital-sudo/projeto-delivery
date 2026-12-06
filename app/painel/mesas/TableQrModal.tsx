"use client";

import { useEffect, useMemo, useState } from "react";
import type { RestaurantTable } from "@/lib/types";
import {
  buildTableMenuUrl,
  normalizeTableCode,
} from "@/lib/tableOrder";
import { buildQrMatrix, buildQrSvgPath, buildQrSvgMarkup } from "@/lib/qrCode";

/**
 * QR Code / link público da mesa (`/painel/mesas` → botão "QR Code").
 *
 * Mostra o QR Code impresso no salão e as ações do lojista:
 *  - copiar o link para compartilhar (WhatsApp, etc.);
 *  - abrir o cardápio como o cliente vê;
 *  - baixar o QR em SVG (vetor, não pixeliza em gráfica);
 *  - imprimir uma folha para colar na mesa.
 *
 * O conteúdo do QR é apenas o cardápio público com o código da mesa
 * (`/<slug>?mesa=CODIGO`) — nenhum dado do painel/comanda é exposto.
 * O código vem de `restaurant_tables.public_code` e, em bases sem a migração
 * 20261203000001, cai para o `id` da mesa.
 */

interface TableQrModalProps {
  table: RestaurantTable;
  /** Slug público da loja (null enquanto a loja ainda não tem slug). */
  slug: string | null;
  /** Nome da loja — cabeçalho da folha de impressão. */
  establishmentName: string;
  onClose: () => void;
}

/** Cor dos módulos do QR (preto é o que imprime com melhor contraste). */
const QR_DARK = "#000000";
const QR_LIGHT = "#ffffff";

export function TableQrModal({
  table,
  slug,
  establishmentName,
  onClose,
}: TableQrModalProps) {
  // Origem usada nos links/QR. Lido só no cliente (o modal abre por clique) —
  // evita divergência de hidratação com o domínio do servidor.
  const [origin] = useState(() =>
    typeof window === "undefined" ? "" : window.location.origin
  );
  const [copied, setCopied] = useState<"link" | "code" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  /** Código público da mesa (fallback: o próprio id). */
  const code = useMemo(() => {
    const stored = normalizeTableCode(table.public_code ?? "");
    return stored || table.id;
  }, [table.public_code, table.id]);

  const tableUrl = useMemo(
    () => (slug ? buildTableMenuUrl(origin, slug, code) : null),
    [origin, slug, code]
  );

  const qr = useMemo(() => {
    const matrix = buildQrMatrix(tableUrl ?? code);
    return {
      size: matrix.size,
      path: buildQrSvgPath(matrix),
      total: matrix.size + 8,
    };
  }, [tableUrl, code]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  /** Copia texto para a área de transferência (silencioso se indisponível). */
  const copyText = async (value: string, target: "link" | "code") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(target);
      setFeedback(null);
    } catch {
      setFeedback(
        "Não foi possível copiar automaticamente. Selecione o texto e copie manualmente."
      );
    }
  };

  /** Baixa o QR Code em SVG (vetor pronto para gráfica). */
  const handleDownload = () => {
    const markup = buildQrSvgMarkup({
      value: tableUrl ?? code,
      dark: QR_DARK,
      light: QR_LIGHT,
    });
    const blob = new Blob([markup], { type: "image/svg+xml;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const safeName = (table.label || "mesa")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase();

    const link = document.createElement("a");
    link.href = href;
    link.download = `qr-${safeName || "mesa"}.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
  };

  /**
   * Abre a folha de impressão em uma janela nova (o lojista imprime e cola na
   * mesa). Usa o mesmo SVG vetorial — nada de imagem rasterizada.
   */
  const handlePrint = () => {
    const markup = buildQrSvgMarkup({
      value: tableUrl ?? code,
      dark: QR_DARK,
      light: QR_LIGHT,
    });
    const storeName = establishmentName.trim() || "Cardápio";
    const html = [
      "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\">",
      `<title>QR Code · ${table.label}</title>`,
      "<style>",
      "@page{margin:16mm}",
      "body{margin:0;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111827;display:flex;align-items:center;justify-content:center;min-height:100vh}",
      ".card{text-align:center;padding:24px;border:2px solid #111827;border-radius:24px;max-width:420px}",
      ".store{font-size:15px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:#4b5563;margin:0}",
      ".table{font-size:42px;font-weight:800;margin:6px 0 0}",
      ".instruction{font-size:15px;color:#374151;margin:12px 0 0;line-height:1.45}",
      ".qr{width:260px;height:260px;margin:20px auto 0;display:block}",
      ".url{font-size:11px;color:#6b7280;word-break:break-all;margin:14px 0 0}",
      "</style></head><body>",
      "<div class=\"card\">",
      `<p class="store">${storeName}</p>`,
      `<p class="table">${table.label}</p>`,
      "<div class=\"qr\">",
      markup,
      "</div>",
      "<p class=\"instruction\">Aponte a câmera do celular para o QR Code, monte seu pedido e envie direto para esta mesa.</p>",
      tableUrl ? `<p class="url">${tableUrl}</p>` : "",
      "</div></body></html>",
    ].join("");

    const printWindow = window.open("", "_blank", "width=520,height=760");
    if (!printWindow) {
      setFeedback(
        "O navegador bloqueou a janela de impressão. Libere pop-ups para este site."
      );
      return;
    }
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  };


  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mesa-qr-title"
        className="max-h-full w-full max-w-md overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="mesa-qr-title" className="text-sm font-bold text-slate-900">
              QR Code · {table.label}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              Imprima e cole na mesa. O cliente escaneia, o cardápio abre já
              vinculado à mesa e o pedido entra na comanda do salão.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar QR Code"
            className="shrink-0 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 transition hover:bg-slate-100"
          >
            Fechar
          </button>
        </div>

        {!slug ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs leading-relaxed text-amber-800"
          >
            Esta loja ainda não tem um <strong>slug público</strong> (endereço
            do cardápio). Cadastre o link em{" "}
            <span className="font-semibold">Configurações</span> para gerar o QR
            Code das mesas.
          </p>
        ) : (
          <>
            <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 text-center">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-500">
                {establishmentName.trim() || "Cardápio"}
              </p>
              <p className="mt-1 text-lg font-bold text-slate-900">
                {table.label}
              </p>
              <svg
                role="img"
                aria-label={`QR Code da ${table.label}`}
                viewBox={`0 0 ${qr.total} ${qr.total}`}
                shapeRendering="crispEdges"
                className="mx-auto mt-3 h-56 w-56"
              >
                <rect width={qr.total} height={qr.total} fill={QR_LIGHT} />
                <g transform="translate(4 4)" fill={QR_DARK}>
                  <path d={qr.path} />
                </g>
              </svg>
              <p className="mt-3 break-all font-mono text-[11px] leading-relaxed text-slate-500">
                {tableUrl}
              </p>
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void copyText(tableUrl ?? "", "link")}
                className="flex-1 rounded-xl bg-yellow-400 px-3 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-yellow-300"
              >
                {copied === "link" ? "Link copiado!" : "Copiar link"}
              </button>
              <button
                type="button"
                onClick={handlePrint}
                className="flex-1 rounded-xl border border-slate-300 px-3 py-2.5 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
              >
                Imprimir QR
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="flex-1 rounded-xl border border-slate-300 px-3 py-2.5 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
              >
                Baixar SVG
              </button>
              <a
                href={tableUrl ?? "#"}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 rounded-xl border border-slate-300 px-3 py-2.5 text-center text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
              >
                Abrir cardápio
              </a>
            </div>
          </>
        )}

        <div className="mt-4 rounded-xl bg-slate-50 px-3.5 py-3 text-[11px] leading-relaxed text-slate-600">
          <p>
            <span className="font-semibold text-slate-700">Código da mesa:</span>{" "}
            <span className="font-mono">{code}</span>{" "}
            <button
              type="button"
              onClick={() => void copyText(code, "code")}
              className="font-semibold text-slate-700 underline transition hover:text-slate-900"
            >
              {copied === "code" ? "copiado" : "copiar"}
            </button>
          </p>
          {!table.public_code ? (
            <p className="mt-1">
              Este código longo é o <strong>id</strong> da mesa (fallback). Rode
              a migração 20261203000001 no Supabase para gerar códigos curtos.
            </p>
          ) : null}
        </div>

        {feedback && (
          <p
            role="alert"
            className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-800"
          >
            {feedback}
          </p>
        )}
      </div>
    </div>
  );
}
