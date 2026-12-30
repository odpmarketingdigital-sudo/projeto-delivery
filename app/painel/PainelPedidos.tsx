"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { KanbanColumn } from "@/app/components/KanbanColumn";
import { OrderDetailsModal } from "@/app/components/OrderDetailsModal";
import { OrdersTable } from "@/app/components/OrdersTable";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import type { OrderStatus, PanelOrder } from "@/lib/types";
import { normalizeOrderStatus } from "@/lib/types";
import {
  orderChannelMeta,
  orderServiceChannel,
  orderStatusLabelForChannel,
  type OrderServiceChannel,
} from "@/lib/orderStatus";
import {
  estimatedDeliveryAtFromNow,
  formatEstimatedDeliveryWindow,
  formatEstimatedDeliveryWindowLabel,
  type EstimatedDeliveryWindow,
} from "@/lib/deliveryEstimate";
import { formatDateBR, todayDateValue } from "@/lib/dateRange";
import { normalizeProductUnit, normalizeQuantity } from "@/lib/units";
import { AdminHeader } from "./components/AdminHeader";
import { OrderSoundControl } from "./components/OrderSoundControl";
import { useOrderSoundContext } from "./components/OrderSoundProvider";

const COLUMNS: {
  status: OrderStatus;
  title: string;
  note?: string;
  highlight?: boolean;
}[] = [
  { status: "pendente", title: "Pendentes / Recebidos", highlight: true },
  { status: "preparando", title: "Em Preparo" },
  {
    status: "entrega",
    title: "Saiu para Entrega",
    // Retirada no balcão usa a mesma etapa, mas com outro nome para o cliente.
    // Mesa não passa por aqui pela ação "Próxima etapa" (conclui direto).
    note: "Retirada: pronto para buscar · Mesa: conclui direto",
  },
  { status: "finalizado", title: "Concluídos / Entregues" },
  { status: "cancelado", title: "Cancelados" },
];

/**
 * Opções do filtro por origem (canal de atendimento).
 *
 * Delivery e Retirada chegam pelo checkout público; Mesa e Balcão são lançados
 * pelo painel (`/painel/mesas` → POST /api/tables/orders).
 */
const CHANNEL_FILTER_OPTIONS: Array<{
  value: OrderServiceChannel | "all";
  label: string;
}> = [
  { value: "all", label: "Todas" },
  { value: "delivery", label: "Delivery" },
  { value: "pickup", label: "Retirada" },
  { value: "table", label: "Mesa" },
  { value: "counter", label: "Balcão" },
];

/** Normaliza linha crua do GET /api/orders para PanelOrder (tolerante). */
function toPanelOrder(raw: unknown): PanelOrder | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const status = normalizeOrderStatus(r.status);
  if (typeof r.id !== "string" || !status) return null;
  const num = (v: unknown, fb = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fb;
  };
  const items = Array.isArray(r.items) ? r.items : [];
  return {
    id: r.id,
    establishment_id: typeof r.establishment_id === "string" ? r.establishment_id : "",
    customer_name: typeof r.customer_name === "string" ? r.customer_name : "Cliente",
    customer_phone: typeof r.customer_phone === "string" ? r.customer_phone : null,
    customer_address:
      typeof r.customer_address === "object" && r.customer_address !== null
        ? (r.customer_address as PanelOrder["customer_address"])
        : null,
    items: items.map((it) => {
      const o = (typeof it === "object" && it !== null ? it : {}) as Record<string, unknown>;
      const unitType = normalizeProductUnit(o.unit_type);
      // Quantidade decimal em peso/volume; `un` continua inteira.
      const qty = normalizeQuantity(o.quantity ?? o.quantidade ?? 1, unitType) ?? 1;
      const unit = num(o.unit_price ?? o.preco, 0);
      const nm = typeof o.name === "string" ? o.name : typeof o.produto === "string" ? o.produto : "Item";
      return {
        product_id: typeof o.product_id === "string" ? o.product_id : undefined,
        name: nm,
        quantity: qty,
        unit_type: unitType,
        unit_price: unit,
        line_total: num(o.line_total, unit * qty),
        addons: Array.isArray(o.addons) ? (o.addons as PanelOrder["items"][number]["addons"]) : [],
        notes: typeof o.notes === "string" ? o.notes : undefined,
        ...(typeof o.half_half === "object" && o.half_half !== null
          ? {
              half_half: o.half_half as PanelOrder["items"][number]["half_half"],
            }
          : {}),
      };
    }),
    subtotal: num(r.subtotal, num(r.total)),
    delivery_fee: num(r.delivery_fee),
    total: num(r.total),
    payment_method: typeof r.payment_method === "string" ? r.payment_method : "—",
    meal_voucher: typeof r.meal_voucher === "string" ? r.meal_voucher : null,
    card_type: typeof r.card_type === "string" ? r.card_type : null,
    card_brand: typeof r.card_brand === "string" ? r.card_brand : null,
    // Taxa de retorno no pagamento na entrega (migração 20261226000001):
    // pedidos antigos não têm as colunas → 0/false/null.
    return_fee_amount: num(r.return_fee_amount),
    requires_pos_terminal: r.requires_pos_terminal === true,
    requires_cash_return: r.requires_cash_return === true,
    cash_return_reason:
      typeof r.cash_return_reason === "string" ? r.cash_return_reason : null,
    change_for: typeof r.change_for === "number" ? r.change_for : null,
    notes: typeof r.notes === "string" ? r.notes : null,
    delivery_type:
      typeof r.delivery_type === "string" ? r.delivery_type : null,
    // Canal de atendimento (migração 20261202000001). Nulo em pedidos antigos:
    // `orderServiceChannel()` deriva da modalidade/endereço.
    service_channel:
      typeof r.service_channel === "string" ? r.service_channel : null,
    table_id: typeof r.table_id === "string" ? r.table_id : null,
    table_label: typeof r.table_label === "string" ? r.table_label : null,
    status,
    cancellation_reason:
      typeof r.cancellation_reason === "string" ? r.cancellation_reason : null,
    estimated_delivery_time:
      typeof r.estimated_delivery_time === "string"
        ? r.estimated_delivery_time
        : null,
    estimated_delivery_at:
      typeof r.estimated_delivery_at === "string"
        ? r.estimated_delivery_at
        : null,
    created_at: typeof r.created_at === "string" ? r.created_at : new Date().toISOString(),
    updated_at: typeof r.updated_at === "string" ? r.updated_at : new Date().toISOString(),
  };
}

/**
 * `true` quando a lista consultada é idêntica à atual (mesmos pedidos, status e
 * timestamps). Evita re-renderizar o Kanban a cada ciclo do polling/Realtime
 * quando nada mudou no painel.
 */
function isSameOrderList(current: PanelOrder[], next: PanelOrder[]): boolean {
  if (current.length !== next.length) return false;
  return current.every((order, index) => {
    const other = next[index];
    return (
      order.id === other.id &&
      order.status === other.status &&
      order.created_at === other.created_at &&
      order.updated_at === other.updated_at &&
      order.total === other.total &&
      order.notes === other.notes &&
      order.estimated_delivery_at === other.estimated_delivery_at &&
      order.cancellation_reason === other.cancellation_reason
    );
  });
}

/**
 * Conteúdo interativo da tela de Pedidos do painel (Client Component).
 *
 * A página (`page.tsx`) é um Server Component que exporta `instant = false`
 * (a rota é protegida por sessão no cliente); a interatividade do Kanban
 * vive aqui.
 */
export function PainelPedidos() {
  const { establishments, selectedId, isSuperAdmin, isLoading: isLoadingEst, error: estError, select } = useEstablishment();
  const [orders, setOrders] = useState<PanelOrder[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [feedback, setFeedback] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  // Pedido aberto direto no formulário de cancelamento (drop na coluna
  // "Cancelados", que exige motivo). Resetado ao abrir/fechar o modal.
  const [cancelOnOpen, setCancelOnOpen] = useState(false);
  // id do card em arraste no Kanban (null = nenhum arraste em andamento).
  const [draggingId, setDraggingId] = useState<string | null>(null);
  // Data selecionada no topo (padrão: hoje no fuso da loja).
  const [selectedDate, setSelectedDate] = useState(() => todayDateValue());
  // Visualização: Kanban (fluxo) ou Lista (tabela). Ambas usam os MESMOS
  // pedidos filtrados pela data selecionada.
  const [view, setView] = useState<"kanban" | "lista">("kanban");
  // Filtro por origem do pedido (canal de atendimento). `all` mostra tudo —
  // inclusive pedidos antigos, cujo canal é derivado de `delivery_type`.
  const [channelFilter, setChannelFilter] = useState<
    OrderServiceChannel | "all"
  >("all");
  const supabase = useRef(createClient());
  // Sequência das requisições: descarta respostas fora de ordem quando o
  // usuário troca de data/loja rapidamente (só a última atualiza a tela).
  const requestSeq = useRef(0);
  // Alerta sonoro de novos pedidos (MP3 em /sound/sound.mp3 + ativação manual
  // para liberar o autoplay do navegador).
  const {
    isEnabled: isSoundEnabled,
    isMuted: isSoundMuted,
    error: soundError,
    enableSound,
    toggleMuted,
    playNewOrderSound,
  } = useOrderSoundContext();
  // IDs já vistos por loja/data. A primeira resposta de cada contexto é uma
  // baseline silenciosa: pedidos pendentes que já existiam não disparam o som.
  const orderAlertRef = useRef<{
    context: string;
    seenIds: Set<string>;
    baselineReady: boolean;
  }>({ context: "", seenIds: new Set(), baselineReady: false });

  const fetchOrders = useCallback(
    async (
      establishmentId: string,
      date: string,
      options?: { silent?: boolean }
    ) => {
      /**
       * `silent` = atualização em segundo plano (polling de 15s e Realtime).
       * Nesse modo o estado de loading NÃO é tocado: ele existe apenas na
       * primeira carga, na troca de loja/data e no botão "Atualizar". Sem isso
       * a tela alternava "Atualizando…" a cada ciclo, piscando o conteúdo.
       */
      const silent = options?.silent === true;
      const seq = ++requestSeq.current;
      if (!silent) setIsLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          establishment_id: establishmentId,
        });
        if (date) params.set("date", date);
        const res = await fetch(`/api/orders?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (seq !== requestSeq.current) return;
        if (!res.ok) throw new Error(data.error ?? "Falha ao carregar pedidos.");
        const list: unknown[] = Array.isArray(data.orders) ? data.orders : [];
        const nextOrders = list
          .map(toPanelOrder)
          .filter((o): o is PanelOrder => o !== null);

        // Detecção de novo pedido pendente. O contexto inclui loja e data:
        // trocar o filtro reinicia a baseline sem tocar os pedidos já listados.
        const contextKey = `${establishmentId}:${date}`;
        const alertState = orderAlertRef.current;
        if (alertState.context !== contextKey) {
          alertState.context = contextKey;
          alertState.seenIds = new Set();
          alertState.baselineReady = false;
        }

        // Só alerta IDs que nunca apareceram neste contexto e que chegaram
        // como `pendente`. Acompanhamos TODOS os status para que um pedido que
        // saiu de pendente e voltou não seja tratado como novo.
        const newPendingOrders = alertState.baselineReady
          ? nextOrders.filter(
              (order) =>
                order.status === "pendente" &&
                !alertState.seenIds.has(order.id)
            )
          : [];

        for (const order of nextOrders) {
          alertState.seenIds.add(order.id);
        }
        alertState.baselineReady = true;

        setOrders((prev) =>
          isSameOrderList(prev, nextOrders) ? prev : nextOrders
        );
        if (newPendingOrders.length > 0) playNewOrderSound();
      } catch (err) {
        if (seq !== requestSeq.current) return;
        // Falha no polling não deve zerar a lista já exibida (evita "piscar").
        if (!silent) setOrders([]);
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        if (!silent && seq === requestSeq.current) setIsLoading(false);
      }
    },
    [playNewOrderSound]
  );

  useEffect(() => {
    if (!selectedId) return;
    // IIFE assíncrona: o setState de loading ocorre fora do corpo síncrono
    // do efeito (evita renders em cascata — react-hooks/set-state-in-effect).
    void (async () => {
      await fetchOrders(selectedId, selectedDate);
    })();
  }, [selectedId, selectedDate, fetchOrders]);

  useEffect(() => {
    if (!selectedId) return;
    const id = window.setInterval(
      () => fetchOrders(selectedId, selectedDate, { silent: true }),
      15000
    );
    return () => window.clearInterval(id);
  }, [selectedId, selectedDate, fetchOrders]);

  useEffect(() => {
    if (!selectedId) return;
    const client = supabase.current;
    const channel = client
      .channel(`orders-${selectedId}-${selectedDate}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "orders",
          filter: `establishment_id=eq.${selectedId}`,
        },
        () => fetchOrders(selectedId, selectedDate, { silent: true })
      )
      .subscribe();
    return () => {
      client.removeChannel(channel);
    };
  }, [selectedId, selectedDate, fetchOrders]);

  /**
   * Atualiza o status via PUT /api/orders (com motivo opcional no cancelamento).
   * A previsão de entrega (min/max) também pode ser enviada junto — o servidor
   * regrava o texto normalizado e o horário previsto a partir de agora.
   * Faz atualização otimista e reverte em caso de erro. Lança o erro para o
   * modal exibir a mensagem sem fechar.
   */
  const updateStatus = useCallback(
    async (
      orderId: string,
      status: OrderStatus,
      cancellationReason?: string,
      estimate?: EstimatedDeliveryWindow
    ) => {
      const previous = orders.find((o) => o.id === orderId);
      setBusyIds((prev) => new Set(prev).add(orderId));
      setFeedback(null);
      setError(null);
      setOrders((cur) =>
        cur.map((o) =>
          o.id === orderId
            ? {
                ...o,
                status,
                // Ao sair de "cancelado" o motivo é limpo (mesma regra da API).
                cancellation_reason:
                  status === "cancelado"
                    ? (cancellationReason ?? o.cancellation_reason ?? null)
                    : null,
                ...(estimate
                  ? {
                      estimated_delivery_time:
                        formatEstimatedDeliveryWindow(estimate),
                      estimated_delivery_at: estimatedDeliveryAtFromNow(estimate),
                    }
                  : {}),
              }
            : o
        )
      );

      try {
        const res = await fetch("/api/orders", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: orderId,
            status,
            ...(cancellationReason
              ? { cancellation_reason: cancellationReason }
              : {}),
            ...(estimate
              ? {
                  estimated_delivery_time_min: estimate.min,
                  estimated_delivery_time_max: estimate.max,
                }
              : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? "Falha ao atualizar.");

        // Mescla a linha atualizada (valores normalizados) na listagem.
        const saved = toPanelOrder(data.order);
        if (saved) {
          setOrders((cur) => cur.map((o) => (o.id === orderId ? saved : o)));
        }

        // Rótulo adaptado ao canal (retirada = "Pronto para buscar", mesa =
        // "Servido", balcão = "Pronto no balcão").
        const channel = previous ? orderServiceChannel(previous) : "delivery";
        let feedbackMessage = `Pedido atualizado para ${orderStatusLabelForChannel(
          status,
          channel
        )}.`;
        if (estimate) {
          const estimateKind =
            channel === "delivery"
              ? "entrega"
              : channel === "table"
                ? "atendimento"
                : "retirada";
          feedbackMessage = `Previsão de ${estimateKind} atualizada para ${formatEstimatedDeliveryWindowLabel(
            estimate
          )}.`;
        }
        if (status === "cancelado") {
          feedbackMessage = "Pedido cancelado e motivo registrado.";
        } else if (previous?.status === "cancelado") {
          feedbackMessage = `Pedido reativado como ${orderStatusLabelForChannel(
            status,
            channel
          )}.`;
        }
        setFeedback(feedbackMessage);
      } catch (err) {
        if (previous) {
          setOrders((cur) =>
            cur.map((o) => (o.id === orderId ? previous : o))
          );
        }
        const message = err instanceof Error ? err.message : "Erro inesperado.";
        setError(message);
        throw err;
      } finally {
        setBusyIds((cur) => {
          const next = new Set(cur);
          next.delete(orderId);
          return next;
        });
      }
    },
    [orders]
  );

  /**
   * Botão **Aceitar pedido** (cards e modal).
   *
   * Envia `action: "accept"` para `PUT /api/orders`: o servidor confirma que o
   * pedido ainda está `pendente`, muda para `preparando` e dispara a mensagem
   * de confirmação no WhatsApp do cliente (Evolution API). É o único ponto do
   * fluxo que avisa o cliente sobre a confirmação — a criação do pedido
   * notifica apenas a loja.
   *
   * Faz atualização otimista e reverte em caso de erro, como `updateStatus`.
   */
  const acceptOrder = useCallback(
    async (orderId: string) => {
      const previous = orders.find((o) => o.id === orderId);
      if (previous && previous.status !== "pendente") return;

      setBusyIds((prev) => new Set(prev).add(orderId));
      setFeedback(null);
      setError(null);
      setOrders((cur) =>
        cur.map((o) =>
          o.id === orderId
            ? { ...o, status: "preparando" as OrderStatus, cancellation_reason: null }
            : o
        )
      );

      try {
        const res = await fetch("/api/orders", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: orderId, action: "accept" }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? "Falha ao aceitar o pedido.");

        const saved = toPanelOrder(data.order);
        if (saved) {
          setOrders((cur) => cur.map((o) => (o.id === orderId ? saved : o)));
        }
        setFeedback(
          "Pedido aceito! O cliente recebeu a confirmação no WhatsApp."
        );
      } catch (err) {
        if (previous) {
          setOrders((cur) =>
            cur.map((o) => (o.id === orderId ? previous : o))
          );
        }
        const message =
          err instanceof Error ? err.message : "Erro inesperado ao aceitar.";
        setError(message);
        throw err;
      } finally {
        setBusyIds((cur) => {
          const next = new Set(cur);
          next.delete(orderId);
          return next;
        });
      }
    },
    [orders]
  );

  /** Callback dos cards: aceita o pedido sem sair do Kanban. */
  const handleAcceptOrder = useCallback(
    (order: PanelOrder) => {
      void acceptOrder(order.id).catch(() => {
        // Erro já tratado e exibido por acceptOrder.
      });
    },
    [acceptOrder]
  );

  /**
   * Ação rápida do card: avança o pedido para a próxima etapa usando a mesma
   * rota `PUT /api/orders` do modal. O destino já vem calculado pelo card
   * (`nextOrderStatusForOrder`), então pedidos de mesa pulam a etapa de entrega
   * e vão direto para "Concluídos / Entregues". `updateStatus` reverte o estado
   * otimista e publica a mensagem de erro no topo do painel.
   *
   * `pendente → preparando` é o aceite do pedido: passa por `acceptOrder`
   * (`action: "accept"`), garantindo a validação no servidor e uma única
   * mensagem de confirmação ao cliente.
   */
  const advanceOrderStatus = useCallback(
    (order: PanelOrder, nextStatus: OrderStatus) => {
      if (order.status === "pendente" && nextStatus === "preparando") {
        handleAcceptOrder(order);
        return;
      }
      void updateStatus(order.id, nextStatus).catch(() => {
        // Erro já tratado e exibido por updateStatus.
      });
    },
    [updateStatus, handleAcceptOrder]
  );

  /**
   * Drag and drop do Kanban: move o card solto para a coluna de destino.
   *
   * - Mesma coluna, pedido inexistente ou atualização em andamento: ignora.
   * - "Cancelados" exige `cancellation_reason` (regra do PUT /api/orders),
   *   então abre o modal já no formulário de cancelamento em vez de aplicar
   *   direto.
   * - Demais colunas: `updateStatus` aplica de forma otimista, chama a API e
   *   mescla a linha retornada. O Realtime/polling do painel e do tracker
   *   (`/pedido/[id]`) mantêm as duas telas sincronizadas.
   */
  const moveOrderToStatus = useCallback(
    (orderId: string, targetStatus: OrderStatus) => {
      // O card sai da coluna de origem imediatamente; encerra o visual de
      // arraste sem depender do evento `dragend` do nó que foi movido.
      setDraggingId(null);
      const order = orders.find((o) => o.id === orderId);
      if (!order || order.status === targetStatus || busyIds.has(orderId)) {
        return;
      }

      if (targetStatus === "cancelado") {
        setCancelOnOpen(true);
        setSelectedOrderId(orderId);
        return;
      }

      // Pendente → Em Preparo é o aceite do pedido: usa a ação dedicada
      // (`action: "accept"`) para o servidor validar e o cliente ser avisado
      // uma única vez.
      if (order.status === "pendente" && targetStatus === "preparando") {
        void acceptOrder(orderId).catch(() => {
          // Erro já tratado e exibido por acceptOrder.
        });
        return;
      }

      void updateStatus(orderId, targetStatus).catch(() => {
        // Erro já tratado e exibido por updateStatus.
      });
    },
    [orders, busyIds, updateStatus, acceptOrder]
  );

  /**
   * Contagem por origem (badge dos filtros) e lista efetivamente exibida.
   *
   * O filtro é aplicado apenas na renderização: os pedidos continuam sendo
   * buscados por inteiro (data + loja), então trocar de origem não dispara nova
   * requisição e o Kanban/Lista nunca ficam defasados do alerta sonoro.
   */
  const channelCounts = useMemo(() => {
    const counts: Record<OrderServiceChannel | "all", number> = {
      all: orders.length,
      delivery: 0,
      pickup: 0,
      table: 0,
      counter: 0,
    };
    for (const order of orders) counts[orderServiceChannel(order)] += 1;
    return counts;
  }, [orders]);

  const visibleOrders = useMemo(
    () =>
      channelFilter === "all"
        ? orders
        : orders.filter((order) => orderServiceChannel(order) === channelFilter),
    [orders, channelFilter]
  );

  const grouped = useMemo(() => {
    const g = {} as Record<OrderStatus, PanelOrder[]>;
    for (const c of COLUMNS) g[c.status] = [];
    for (const o of visibleOrders) {
      const key = normalizeOrderStatus(o.status) ?? "pendente";
      g[key].push(o);
    }
    return g;
  }, [visibleOrders]);

  const shortNumbers = useMemo(() => {
    const sorted = [...orders].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const map = new Map<string, string>();
    sorted.forEach((o, i) => map.set(o.id, `#${String(i + 1).padStart(4, "0")}`));
    return map;
  }, [orders]);

  const pendingCount = grouped.pendente.length;

  const selectedOrder = useMemo(
    () => orders.find((o) => o.id === selectedOrderId) ?? null,
    [orders, selectedOrderId]
  );
  const selectedShortNumber = selectedOrder
    ? (shortNumbers.get(selectedOrder.id) ?? `#${selectedOrder.id.slice(0, 8)}`)
    : "";
  const establishmentName =
    establishments.find((e) => e.id === selectedId)?.name ?? "Estabelecimento";

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-3 overflow-x-hidden p-4 sm:gap-5 sm:p-6 lg:p-8">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900 sm:text-lg">
              <span className="truncate">Pedidos em tempo real</span>
              {pendingCount > 0 && (
                <span className="shrink-0 rounded-full bg-yellow-400 px-2.5 py-0.5 text-xs font-bold tabular-nums text-slate-950">
                  {pendingCount} novo{pendingCount > 1 ? "s" : ""}
                </span>
              )}
            </h2>
            {/* Explicação longa: só no desktop, para o celular priorizar os
                pedidos (a primeira etapa começa logo abaixo do título). */}
            <p className="mt-1 hidden text-sm text-slate-600 sm:block">
              Pedidos de {formatDateBR(selectedDate)} · alterne entre Kanban e
              Lista e abra os detalhes para gerenciar o pedido. No Kanban,
              arraste os cards entre as colunas — no celular, use “Próxima
              etapa” ou o seletor de status no modal.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:justify-end sm:gap-2">
            <OrderSoundControl
              isEnabled={isSoundEnabled}
              isMuted={isSoundMuted}
              error={soundError}
              onEnable={enableSound}
              onToggleMute={toggleMuted}
            />
            <div className="flex h-9 items-center gap-1 rounded-lg border border-slate-300 bg-white pl-2 pr-1">
              <label
                htmlFor="orders-date"
                className="sr-only sm:not-sr-only sm:text-[11px] sm:font-semibold sm:uppercase sm:tracking-wider sm:text-slate-500"
              >
                Data
              </label>
              <input
                id="orders-date"
                type="date"
                value={selectedDate}
                onChange={(e) =>
                  setSelectedDate(e.target.value || todayDateValue())
                }
                className="h-7 rounded-md border border-slate-300 bg-white px-1.5 text-xs text-slate-900 outline-none [color-scheme:light] focus:border-amber-500 sm:text-sm"
              />
              <button
                type="button"
                onClick={() => setSelectedDate(todayDateValue())}
                className="h-7 rounded-md px-2 text-[11px] font-bold text-amber-600 transition hover:bg-amber-50 sm:text-xs"
              >
                Hoje
              </button>
            </div>
            <div
              role="group"
              aria-label="Visualização dos pedidos"
              className="inline-flex h-9 overflow-hidden rounded-lg border border-slate-300"
            >
              <button
                type="button"
                onClick={() => setView("kanban")}
                aria-pressed={view === "kanban"}
                className={`inline-flex items-center px-2.5 text-xs font-bold transition sm:px-3 ${
                  view === "kanban"
                    ? "bg-yellow-400 text-slate-950"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                Kanban
              </button>
              <button
                type="button"
                onClick={() => setView("lista")}
                aria-pressed={view === "lista"}
                className={`inline-flex items-center px-2.5 text-xs font-bold transition sm:px-3 ${
                  view === "lista"
                    ? "bg-yellow-400 text-slate-950"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                Lista
              </button>
            </div>
            {isSuperAdmin && (
              <select
                aria-label="Estabelecimento"
                value={selectedId ?? ""}
                onChange={(e) => select(e.target.value)}
                className="h-9 max-w-[11rem] rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 sm:max-w-none sm:px-3 sm:text-sm"
              >
                {establishments.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() =>
                selectedId && fetchOrders(selectedId, selectedDate)
              }
              disabled={!selectedId || isLoading}
              className="h-9 rounded-lg border border-slate-300 px-3 text-xs font-semibold text-slate-700 transition hover:border-amber-300 hover:text-slate-900 disabled:opacity-50 sm:text-sm"
            >
              {isLoading ? "Atualizando…" : "Atualizar"}
            </button>
          </div>
        </div>

        {/*
          Filtro por origem (canal de atendimento). Os ícones/rótulos vêm de
          `orderChannelMeta`, a mesma fonte do badge de origem dos cards, então
          filtro e card nunca divergem. Overflow horizontal no celular para não
          empurrar o Kanban para baixo.
        */}
        <div
          role="group"
          aria-label="Filtrar pedidos por origem"
          className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {CHANNEL_FILTER_OPTIONS.map((option) => {
            const isActive = channelFilter === option.value;
            const meta =
              option.value === "all"
                ? null
                : orderChannelMeta({ service_channel: option.value });
            const count = channelCounts[option.value];
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => setChannelFilter(option.value)}
                aria-pressed={isActive}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
                  isActive
                    ? "border-slate-900 bg-slate-900 text-white"
                    : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900"
                }`}
              >
                {meta && <span aria-hidden="true">{meta.icon}</span>}
                {option.label}
                <span
                  className={`rounded-full px-1.5 text-[10px] font-bold tabular-nums ${
                    isActive
                      ? "bg-white/20 text-white"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {feedback && (
          <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
            {feedback}
          </p>
        )}
        {(error || estError) && (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {error ?? estError}
          </p>
        )}
        {(isLoadingEst || (isLoading && orders.length === 0)) && (
          <p className="text-sm text-slate-600">Carregando pedidos…</p>
        )}
        {!isLoading && orders.length > 0 && visibleOrders.length === 0 && (
          <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-600">
            Nenhum pedido dessa origem em {formatDateBR(selectedDate)}.{" "}
            <button
              type="button"
              onClick={() => setChannelFilter("all")}
              className="font-semibold text-amber-600 underline-offset-2 hover:underline"
            >
              Ver todas as origens
            </button>
          </p>
        )}

        <div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2 xl:grid-cols-5">
          {view === "kanban" ? (
            COLUMNS.map((col) => (
              <KanbanColumn
                key={col.status}
                title={col.title}
                note={col.note}
                status={col.status}
                orders={grouped[col.status]}
                shortNumbers={shortNumbers}
                onOpenOrder={(order) => {
                  setCancelOnOpen(false);
                  setSelectedOrderId(order.id);
                }}
                onAdvanceOrder={advanceOrderStatus}
                onAcceptOrder={handleAcceptOrder}
                busyIds={busyIds}
                onDropOrder={moveOrderToStatus}
                onDragStartOrder={(order) => setDraggingId(order.id)}
                onDragEndOrder={() => setDraggingId(null)}
                draggingId={draggingId}
                highlight={col.highlight}
              />
            ))
          ) : (
            <div className="lg:col-span-2 xl:col-span-5">
              <OrdersTable
                orders={visibleOrders}
                shortNumbers={shortNumbers}
                busyIds={busyIds}
                onAcceptOrder={handleAcceptOrder}
                onOpenOrder={(order) => setSelectedOrderId(order.id)}
                onUpdateOrderStatus={moveOrderToStatus}
                establishmentName={establishmentName}
              />
            </div>
          )}
        </div>
      </main>

      {selectedOrder && (
        <OrderDetailsModal
          key={selectedOrder.id}
          order={selectedOrder}
          shortNumber={selectedShortNumber}
          establishmentName={establishmentName}
          isBusy={busyIds.has(selectedOrder.id)}
          initialCancelMode={cancelOnOpen}
          onClose={() => {
            setSelectedOrderId(null);
            setCancelOnOpen(false);
          }}
          onUpdateStatus={updateStatus}
          onAcceptOrder={acceptOrder}
        />
      )}
    </div>
  );
}
