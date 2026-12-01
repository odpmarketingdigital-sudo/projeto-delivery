"use client";

/**
 * Desenho do QR Code do Pix Direto.
 *
 * A matriz vem de `createQrCode` (`lib/pix/qr.ts`) — implementação própria, sem
 * dependência externa — e é convertida em um `<svg>` com um único `<path>`.
 * Como o SVG é vetorial, o QR continua nítido em telas de alta densidade e na
 * impressão do comprovante.
 */

import { useMemo } from "react";

import { createQrCode } from "@/lib/pix/qr";

interface PixQrCodeProps {
  /** BR Code (Pix Copia e Cola) que será codificado. */
  payload: string;
  /** Tamanho renderizado em pixels (lado do quadrado). */
  size?: number;
  /** Margem de silêncio em módulos — o padrão EMV exige no mínimo 4. */
  margin?: number;
  /** `aria-label` do SVG (default: "QR Code Pix"). */
  title?: string;
  className?: string;
}

export function PixQrCode({
  payload,
  size = 240,
  margin = 4,
  title = "QR Code Pix",
  className,
}: PixQrCodeProps) {
  const qr = useMemo(() => {
    try {
      return createQrCode(payload, { errorCorrectionLevel: "M" });
    } catch {
      // Conteúdo grande demais ou vazio: o checkout trata como indisponível.
      return null;
    }
  }, [payload]);

  const path = useMemo(() => {
    if (!qr) return "";
    const commands: string[] = [];

    for (let row = 0; row < qr.size; row += 1) {
      const line = qr.modules[row];
      for (let col = 0; col < line.length; col += 1) {
        if (line[col]) {
          // Um quadrado de 1x1 por módulo escuro; `crispEdges` evita borrão.
          commands.push(`M${col + margin} ${row + margin}h1v1h-1z`);
        }
      }
    }

    return commands.join("");
  }, [qr, margin]);

  if (!qr || !path) {
    return (
      <div
        className={`flex items-center justify-center rounded-xl border border-dashed border-gray-300 text-center text-xs font-medium text-gray-400 dark:border-gray-600 dark:text-gray-500 ${className ?? ""}`}
        style={{ width: size, height: size }}
      >
        QR Code indisponível
      </div>
    );
  }

  const total = qr.size + margin * 2;

  return (
    <svg
      role="img"
      aria-label={title}
      viewBox={`0 0 ${total} ${total}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={total} height={total} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}
