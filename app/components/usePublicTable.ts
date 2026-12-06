"use client";

import { useEffect, useRef, useState } from "react";
import {
  clearStoredTable,
  readStoredTable,
  readTableCodeFromSearch,
  saveStoredTable,
  type PublicTable,
} from "@/lib/tableOrder";

/**
 * Mesa do salão vinculada à visita atual (QR Code impresso na mesa).
 *
 * O cliente escaneia o QR (`/<slug>?mesa=CODIGO`) e o cardápio valida a mesa em
 * `GET /api/tables/public`, que confere loja + mesa e devolve só os dados
 * públicos (id, código, rótulo e status). A mesa validada fica memorizada no
 * `sessionStorage` (`lib/tableOrder`) para o checkout aberto pela sacola não
 * perder o vínculo.
 *
 * Erros são tratados como "sem mesa": o cliente continua podendo pedir
 * normalmente (entrega/retirada) e vê o aviso do QR inválido na vitrine.
 */
export interface PublicTableState {
  /** Mesa validada (null quando não há QR ou ele não pôde ser confirmado). */
  table: PublicTable | null;
  /** Aviso amigável do QR inválido/loja fora do ar (null quando tudo certo). */
  error: string | null;
}

/** Estado resolvido para uma loja específica (evita vazar mesa de outra loja). */
interface ResolvedTable extends PublicTableState {
  slug: string;
}

export function usePublicTable(
  slug: string | null | undefined
): PublicTableState {
  const normalizedSlug = slug?.trim() ?? "";
  const [resolved, setResolved] = useState<ResolvedTable | null>(null);
  // Descarta respostas fora de ordem (troca rápida de loja).
  const sequence = useRef(0);

  useEffect(() => {
    if (!normalizedSlug) return;
    const current = ++sequence.current;

    // Código da URL (QR recém-escaneado) ou o memorizado na sessão (checkout
    // aberto pela sacola, sem a query).
    const code =
      readTableCodeFromSearch(window.location.search) ||
      readStoredTable(normalizedSlug)?.code ||
      "";
    if (!code) return;

    (async () => {
      try {
        const query = new URLSearchParams({ slug: normalizedSlug, code });
        const res = await fetch(`/api/tables/public?${query.toString()}`, {
          cache: "no-store",
        });
        const data = (await res.json().catch(() => ({}))) as {
          table?: PublicTable;
          error?: string;
        };
        if (current !== sequence.current) return;

        if (!res.ok || !data.table) {
          // QR antigo/mesa liberada: esquece o vínculo e avisa o cliente.
          clearStoredTable();
          setResolved({
            slug: normalizedSlug,
            table: null,
            error: data.error ?? "Não foi possível confirmar a mesa.",
          });
          return;
        }

        saveStoredTable({
          slug: normalizedSlug,
          id: data.table.id,
          code: data.table.code,
          label: data.table.label,
        });
        setResolved({ slug: normalizedSlug, table: data.table, error: null });
      } catch {
        if (current !== sequence.current) return;
        setResolved({
          slug: normalizedSlug,
          table: null,
          error:
            "Não foi possível confirmar a mesa agora. Verifique sua conexão e tente novamente.",
        });
      }
    })();
  }, [normalizedSlug]);

  // Só vale o resultado da loja atual (o cliente pode trocar de cardápio).
  const value = resolved?.slug === normalizedSlug ? resolved : null;
  return { table: value?.table ?? null, error: value?.error ?? null };
}
