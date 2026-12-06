"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicTable } from "@/lib/tableOrder";
import type { PublicTableOrder } from "@/lib/types";

/**
 * Pedidos já lançados na MESA (resumo público da comanda).
 *
 * Consulta `GET /api/tables/public/orders` com o código do QR Code da mesa e
 * devolve somente o que o cliente precisa para acompanhar o consumo: pedidos da
 * sessão (em produção + entregues, nunca cancelados), itens e total acumulado.
 *
 * O endpoint revalida loja + mesa a cada consulta: se a conta for pedida
 * (`fechando`) ou o QR deixar de valer, o `error` traz a mensagem do servidor.
 */
export interface PublicTableOrdersState {
  /** Pedidos da sessão em ordem de lançamento. */
  orders: PublicTableOrder[];
  /** Consumo acumulado da sessão em R$ (soma dos pedidos listados). */
  total: number;
  /** Quantidade de pedidos na comanda (cabeçalho do resumo). */
  ordersCount: number;
  /** true enquanto a primeira resposta da mesa atual não chegou. */
  isLoading: boolean;
  /** Aviso do servidor (QR inválido, conta pedida, falha de rede). */
  error: string | null;
  /** Refaz a consulta (após enviar um pedido ou no botão "Atualizar"). */
  refresh: () => void;
}

/** Resumo já resolvido para a mesa informada (evita vazar dados de outra). */
interface ResolvedSummary {
  /** `slug:codigo` da mesa que originou a resposta. */
  key: string;
  orders: PublicTableOrder[];
  total: number;
  ordersCount: number;
  error: string | null;
}

/** Resposta esperada de `GET /api/tables/public/orders`. */
interface SummaryResponse {
  orders?: PublicTableOrder[];
  total?: number;
  orders_count?: number;
  error?: string;
}

export function usePublicTableOrders(
  slug: string | null | undefined,
  table: PublicTable | null | undefined
): PublicTableOrdersState {
  const normalizedSlug = slug?.trim() ?? "";
  const code = table?.code?.trim() ?? "";
  const key = normalizedSlug && code ? `${normalizedSlug}:${code}` : "";

  const [resolved, setResolved] = useState<ResolvedSummary | null>(null);
  // Incrementado por `refresh()` para refazer a consulta imediatamente.
  const [attempt, setAttempt] = useState(0);
  // Descarta respostas fora de ordem (troca rápida de mesa/loja).
  const sequence = useRef(0);

  useEffect(() => {
    if (!key) return;
    const current = ++sequence.current;

    (async () => {
      try {
        const query = new URLSearchParams({
          slug: normalizedSlug,
          code,
        });
        const res = await fetch(
          `/api/tables/public/orders?${query.toString()}`,
          { cache: "no-store" }
        );
        const data = (await res.json().catch(() => ({}))) as SummaryResponse;
        if (current !== sequence.current) return;

        if (!res.ok) {
          setResolved({
            key,
            orders: [],
            total: 0,
            ordersCount: 0,
            error: data.error ?? "Não foi possível carregar os pedidos da mesa.",
          });
          return;
        }

        const orders = Array.isArray(data.orders) ? data.orders : [];
        setResolved({
          key,
          orders,
          total: typeof data.total === "number" ? data.total : 0,
          ordersCount:
            typeof data.orders_count === "number"
              ? data.orders_count
              : orders.length,
          error: null,
        });
      } catch {
        if (current !== sequence.current) return;
        setResolved({
          key,
          orders: [],
          total: 0,
          ordersCount: 0,
          error:
            "Não foi possível carregar os pedidos da mesa agora. Verifique sua conexão e tente novamente.",
        });
      }
    })();
  }, [key, normalizedSlug, code, attempt]);

  const refresh = useCallback(() => setAttempt((value) => value + 1), []);

  // Só vale o resultado da mesa atual; antes da primeira resposta = carregando.
  // (A consulta de `refresh()` mantém os dados anteriores na tela.)
  const value = resolved?.key === key ? resolved : null;
  return {
    orders: value?.orders ?? [],
    total: value?.total ?? 0,
    ordersCount: value?.ordersCount ?? 0,
    isLoading: key !== "" && value == null,
    error: value?.error ?? null,
    refresh,
  };
}
