"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { getBusinessProfile } from "@/lib/businessProfile";
import {
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  type RestaurantTable,
  type RestaurantTableStatus,
  type TableSession,
  type TableSessionOrder,
} from "@/lib/types";
import { InStoreOrderModal } from "./InStoreOrderModal";
import { TableComandaDrawer } from "./TableComandaDrawer";
import { TablePaymentModal } from "./TablePaymentModal";
import { TableQrModal } from "./TableQrModal";

/**
 * Mapa de salão do painel (`/painel/mesas`).
 *
 * Lista as mesas do estabelecimento (`GET /api/tables`), mostra o consumo da
 * sessão aberta (`GET /api/tables/session`) na gaveta da comanda, permite gerir
 * o cadastro (`POST`/`PUT`/`DELETE /api/tables`), lançar pedidos no salão
 * (`POST /api/tables/orders`, via <InStoreOrderModal>), quitar cada pedido
 * individualmente (`PATCH /api/tables/orders`) e fechar a conta recebendo na
 * forma escolhida (`PUT /api/tables { action: "close", payment_method }`),
 * imprimindo a comanda na bobina térmica de 58 mm ou 80 mm.
 *
 * Regra de negócio central: o status da mesa é derivado do fluxo de pedidos —
 * `request_bill` marca "fechando" (conta pedida), `close` finaliza os pedidos da
 * comanda e libera a mesa. A comanda soma os pedidos em produção e também os já
 * entregues (`finalizado`) desde a abertura da mesa, porque o cliente continua
 * sentado até fechar a conta (`lib/tableSession.ts`). O histórico nunca é
 * apagado (`table_label` fica no pedido).
 *
 * **Modo garçom** (`isWaiterMode`, lido do cookie httpOnly em `page.tsx`): o
 * aparelho do salão lança pedido, quita e fecha conta, mas não vê o cadastro de
 * mesas (criar/gerar/renomear/excluir) — o servidor também recusa essas
 * escritas (`app/api/tables/route.ts`).
 */

/** Filtro rápido do salão (todos ou um status específico). */
type TableFilter = "all" | RestaurantTableStatus;

/** Rótulos e cores de cada status de mesa. */
const TABLE_STATUS_META: Record<
  RestaurantTableStatus,
  { label: string; className: string; dot: string }
> = {
  livre: {
    label: "Livre",
    className: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
  },
  ocupada: {
    label: "Ocupada",
    className: "border-amber-300 bg-amber-50 text-amber-700",
    dot: "bg-amber-500",
  },
  fechando: {
    label: "Pediu conta",
    className: "border-sky-300 bg-sky-50 text-sky-700",
    dot: "bg-sky-500",
  },
};

/** Formata valores em R$. */
function currency(value: number): string {
  return Number(value || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export function PainelMesas({
  isWaiterMode = false,
}: {
  /**
   * Aparelho no **modo garçom** (`lib/waiterMode.ts`): lido do cookie httpOnly
   * no Server Component `page.tsx`. Esconde o cadastro de mesas — o servidor
   * também recusa `POST`/`PUT`/`DELETE` de cadastro nesse modo.
   */
  isWaiterMode?: boolean;
}) {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading: isLoadingEst,
    error: estError,
    select,
  } = useEstablishment();

  const [tables, setTables] = useState<RestaurantTable[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Cadastro: nova mesa individual e geração em lote.
  const [newLabel, setNewLabel] = useState("");
  const [generateCount, setGenerateCount] = useState("10");
  const [generatePrefix, setGeneratePrefix] = useState("Mesa");
  const [isSaving, setIsSaving] = useState(false);
  const [isCreateOpen, setIsCreateOpen] = useState(true);

  // Filtro rápido da grade do salão.
  const [statusFilter, setStatusFilter] = useState<TableFilter>("all");

  // Ação em andamento (id da mesa) para desabilitar botões durante a chamada.
  const [busyTableId, setBusyTableId] = useState<string | null>(null);

  // Pedido com a marcação de pagamento em andamento (comanda da mesa).
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);

  // Sessão aberta da mesa selecionada.
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);
  const [session, setSession] = useState<TableSession | null>(null);
  const [isLoadingSession, setIsLoadingSession] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // Lançamento de pedido no salão (mesa ou balcão).
  const [orderTarget, setOrderTarget] = useState<
    { channel: "table" | "counter"; table: RestaurantTable | null } | null
  >(null);

  // Edição do nome da mesa selecionada e exclusão (mesas livres).
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<RestaurantTable | null>(
    null
  );

  // QR Code / link público da mesa (menu "QR Code" do card).
  const [qrTarget, setQrTarget] = useState<RestaurantTable | null>(null);

  // Modal de recebimento parcial/divisão da conta (mesa em cobrança).
  const [paymentTarget, setPaymentTarget] = useState<RestaurantTable | null>(
    null
  );

  // Forma de pagamento pré-selecionada no modal (vem do seletor da gaveta ou
  // do padrão "dinheiro" ao abrir pela lista de mesas).
  const [paymentInitialMethod, setPaymentInitialMethod] =
    useState<InStorePaymentMethod>("dinheiro");

  // Descarta respostas fora de ordem quando o estabelecimento muda rápido.
  const requestSeq = useRef(0);

  const fetchTables = useCallback(async () => {
    if (!selectedId) return;
    const seq = ++requestSeq.current;
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/tables?establishment_id=${encodeURIComponent(selectedId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        tables?: RestaurantTable[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao carregar as mesas.");
      if (seq !== requestSeq.current) return;
      setTables(data.tables ?? []);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setTables([]);
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      if (seq === requestSeq.current) setIsLoading(false);
    }
  }, [selectedId]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await fetchTables();
    })();
    return () => {
      active = false;
    };
  }, [fetchTables]);


  /** Carrega a comanda aberta de uma mesa. */
  const fetchSession = useCallback(async (tableId: string) => {
    setIsLoadingSession(true);
    setSessionError(null);
    try {
      const res = await fetch(
        `/api/tables/session?table_id=${encodeURIComponent(tableId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        orders?: TableSessionOrder[];
        open_orders?: number;
        open_total?: number;
        paid_total?: number;
        unpaid_total?: number;
        item_payments?: TableSession["item_payments"];
        service_fee_percent?: number | string | null;
        service_fee_total?: number | string | null;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao carregar a comanda.");
      setSession({
        orders: data.orders ?? [],
        open_orders: Number(data.open_orders) || 0,
        open_total: Number(data.open_total) || 0,
        paid_total: Number(data.paid_total) || 0,
        unpaid_total: Number(data.unpaid_total) || 0,
        item_payments: data.item_payments ?? [],
        service_fee_percent: Number(data.service_fee_percent) || 0,
        service_fee_total: Number(data.service_fee_total) || 0,
      });
    } catch (err) {
      setSession(null);
      setSessionError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoadingSession(false);
    }
  }, []);

  /**
   * Seleciona a mesa cuja comanda será exibida.
   *
   * O reset da sessão e do rascunho de nome acontece aqui (e não em um efeito)
   * para evitar renders em cascata: o efeito abaixo fica só com a busca.
   */
  const selectTable = useCallback((table: RestaurantTable | null) => {
    setSelectedTableId(table?.id ?? null);
    setRenameDraft(table?.label ?? "");
    setSession(null);
    setSessionError(null);
    // Já entra em estado de carregamento: evita a mensagem "nenhum pedido"
    // piscando antes da primeira busca da comanda.
    setIsLoadingSession(Boolean(table));
  }, []);

  useEffect(() => {
    if (!selectedTableId) return;
    let active = true;
    (async () => {
      if (active) await fetchSession(selectedTableId);
    })();
    return () => {
      active = false;
    };
  }, [selectedTableId, fetchSession]);

  const selectedTable = useMemo(
    () => tables.find((item) => item.id === selectedTableId) ?? null,
    [tables, selectedTableId]
  );

  /** Nome da loja para o cabeçalho do cupom térmico. */
  const establishmentName = useMemo(
    () => establishments.find((est) => est.id === selectedId)?.name ?? "",
    [establishments, selectedId]
  );

  /**
   * Slug público da loja — base do link/QR Code das mesas
   * (`/<slug>?mesa=CODIGO`). `null` quando a loja ainda não tem slug cadastrado;
   * o modal de QR avisa o lojista nesse caso.
   */
  const establishmentSlug = useMemo(
    () =>
      establishments.find((est) => est.id === selectedId)?.slug?.trim() || null,
    [establishments, selectedId]
  );

  /**
   * Perfil do ramo da loja selecionada (`lib/businessProfile.ts`):
   *  - `showHalfAndHalf` → meio a meio no lançamento de pedido do salão;
   *  - `showTables` → em "Outros ramos" o módulo Mesas não existe (o item some
   *    do menu); a rota continua válida e mostra um aviso discreto, sem quebrar
   *    deep-links antigos nem travar a tela;
   *  - `observationPlaceholder` → texto de ajuda do campo de observação do item.
   */
  const businessProfile = useMemo(
    () =>
      getBusinessProfile(
        establishments.find((est) => est.id === selectedId) ?? null
      ),
    [establishments, selectedId]
  );

  const summary = useMemo(() => {
    const counts = { livre: 0, ocupada: 0, fechando: 0 };
    let openTotal = 0;
    let openOrders = 0;
    for (const table of tables) {
      counts[table.status] += 1;
      openTotal += Number(table.open_total) || 0;
      openOrders += Number(table.open_orders) || 0;
    }
    return { ...counts, openTotal, openOrders, total: tables.length };
  }, [tables]);

  const filteredTables = useMemo(
    () =>
      statusFilter === "all"
        ? tables
        : tables.filter((table) => table.status === statusFilter),
    [tables, statusFilter]
  );

  const filterOptions: Array<{
    value: TableFilter;
    label: string;
    count: number;
  }> = [
    { value: "all", label: "Todas", count: summary.total },
    { value: "livre", label: "Livres", count: summary.livre },
    { value: "ocupada", label: "Ocupadas", count: summary.ocupada },
    { value: "fechando", label: "Fechando conta", count: summary.fechando },
  ];

  /** Cria uma mesa individual (POST /api/tables). */
  const handleCreate = useCallback(async () => {
    const label = newLabel.trim();
    if (!selectedId) return;
    if (!label) {
      setError("Informe o nome da mesa (ex.: Mesa 01).");
      return;
    }
    setIsSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/tables", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ establishment_id: selectedId, label }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        table?: RestaurantTable;
        error?: string;
      };
      if (!res.ok || !data.table) {
        throw new Error(data.error ?? "Falha ao criar a mesa.");
      }
      setNewLabel("");
      setFeedback(`Mesa “${data.table.label}” criada.`);
      await fetchTables();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [newLabel, selectedId, fetchTables]);

  /** Gera mesas em lote ("Mesa 01" .. "Mesa NN"). */
  const handleGenerate = useCallback(async () => {
    if (!selectedId) return;
    setIsSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/tables", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: selectedId,
          generate: {
            count: Number(generateCount) || 10,
            prefix: generatePrefix.trim() || "Mesa",
          },
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        tables?: RestaurantTable[];
        skipped?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao gerar as mesas.");
      const created = data.tables?.length ?? 0;
      const skipped = data.skipped ?? 0;
      setFeedback(
        `Mesas geradas: ${created}${skipped > 0 ? ` (${skipped} já existiam)` : ""}.`
      );
      await fetchTables();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSaving(false);
    }
  }, [selectedId, generateCount, generatePrefix, fetchTables]);

  /** Executa uma ação de sessão da mesa (pedir conta, fechar, reabrir). */
  const runAction = useCallback(
    async (
      table: RestaurantTable,
      action: "request_bill" | "close" | "reopen",
      /**
       * Forma de pagamento recebida no salão — usada só no `close`, que grava
       * o método nos pedidos que ainda estavam pendentes (conta dividida
       * preserva o método dos já quitados).
       */
      paymentMethod?: InStorePaymentMethod
    ) => {
      setBusyTableId(table.id);
      setError(null);
      setFeedback(null);
      try {
        const res = await fetch("/api/tables", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: table.id,
            action,
            ...(action === "close" && paymentMethod
              ? { payment_method: paymentMethod }
              : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          closed_orders?: number;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error ?? "Falha ao atualizar a mesa.");

        if (action === "close") {
          const closed = data.closed_orders ?? 0;
          setFeedback(
            `${table.label} liberada${closed > 0 ? ` (${closed} pedido(s) finalizado(s))` : ""}${
              paymentMethod ? ` · recebido em ${paymentMethodLabel(paymentMethod)}` : ""
            }.`
          );
        } else if (action === "request_bill") {
          setFeedback(`Conta pedida na ${table.label}.`);
        } else {
          setFeedback(`${table.label} reaberta.`);
        }

        await fetchTables();
        if (selectedTableId === table.id) await fetchSession(table.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        setBusyTableId(null);
      }
    },
    [fetchTables, fetchSession, selectedTableId]
  );

  /**
   * Quita (ou reabre) UM pedido da comanda (`PATCH /api/tables/orders`).
   *
   * É o que permite **dividir a conta**: cada pedido pode ser recebido
   * separadamente — na forma escolhida na gaveta, gravada no próprio pedido —
   * e o servidor recalcula “recebido”/“a receber” da sessão no próximo
   * `GET /api/tables/session`.
   */
  const handleTogglePayment = useCallback(
    async (order: TableSessionOrder, paymentMethod?: InStorePaymentMethod) => {
      const markPaid =
        (order.payment_status ?? "").trim().toLowerCase() !== "pago";
      setBusyOrderId(order.id);
      setError(null);
      setFeedback(null);
      try {
        const res = await fetch("/api/tables/orders", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            order_id: order.id,
            action: markPaid ? "mark_paid" : "mark_unpaid",
            ...(markPaid && paymentMethod
              ? { payment_method: paymentMethod }
              : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao atualizar o pagamento.");
        }
        setFeedback(
          markPaid
            ? `Pedido recebido${paymentMethod ? ` em ${paymentMethodLabel(paymentMethod)}` : ""}.`
            : "Pagamento do pedido desmarcado."
        );
        await fetchTables();
        if (selectedTableId) await fetchSession(selectedTableId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        setBusyOrderId(null);
      }
    },
    [fetchTables, fetchSession, selectedTableId]
  );

  /**
   * “Fechar conta” da mesa (botão da lista ou da gaveta da comanda).
   *
   * Com saldo a receber abre o `TablePaymentModal` — é lá que o operador
   * escolhe a forma, divide a conta e decide o switch opcional “Cobrar taxa de
   * garçom”, e o servidor lança consumo + taxa no caixa. Sem saldo (consumo já
   * marcado como pago na comanda) libera direto por `PUT /api/tables { action:
   * "close" }`, porque não há consumo a receber nem base de cálculo para taxa.
   */
  const handleCloseBill = useCallback(
    async (
      table: RestaurantTable,
      paymentMethod: InStorePaymentMethod = "dinheiro"
    ) => {
      const openTotal = Number(table.open_total) || 0;
      const paidTotal = Number(table.paid_total) || 0;
      if (openTotal - paidTotal > 0.005) {
        setPaymentInitialMethod(paymentMethod);
        setPaymentTarget(table);
        return;
      }
      await runAction(table, "close", paymentMethod);
      selectTable(null);
    },
    [runAction, selectTable]
  );

  /** Renomeia a mesa selecionada (PUT /api/tables). */
  const handleRename = useCallback(async () => {
    if (!selectedTable) return;
    const label = renameDraft.trim();
    if (!label || label === selectedTable.label) return;
    setBusyTableId(selectedTable.id);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/tables", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: selectedTable.id, label }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Falha ao renomear a mesa.");
      setFeedback(`Mesa renomeada para “${label}”.`);
      await fetchTables();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setBusyTableId(null);
    }
  }, [selectedTable, renameDraft, fetchTables]);

  /** Exclui uma mesa livre (DELETE /api/tables). */
  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setBusyTableId(deleteTarget.id);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/tables?id=${encodeURIComponent(deleteTarget.id)}`,
        { method: "DELETE" }
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Falha ao excluir a mesa.");
      if (selectedTableId === deleteTarget.id) selectTable(null);
      setFeedback(`Mesa “${deleteTarget.label}” excluída.`);
      setDeleteTarget(null);
      await fetchTables();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setBusyTableId(null);
    }
  }, [deleteTarget, selectedTableId, fetchTables, selectTable]);

  /** Chamado pelo modal após criar o pedido no salão. */
  const handleOrderCreated = useCallback(
    (message: string) => {
      setFeedback(message);
      setError(null);
      void fetchTables();
      if (selectedTableId) void fetchSession(selectedTableId);
    },
    [fetchTables, fetchSession, selectedTableId]
  );

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        {/* Ramo sem salão (ex.: petshop, distribuidora): o item "Mesas" já não
            aparece no menu — quem chega aqui por link salvo recebe um aviso
            discreto, sem travar a tela nem quebrar a rota. */}
        {!businessProfile.showTables && (
          <div
            role="status"
            className="flex flex-col gap-1 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 sm:flex-row sm:items-center sm:justify-between"
          >
            <p>
              <strong>Mesas e salão</strong> não faz parte do ramo{" "}
              <strong>{businessProfile.label}</strong>. Se a sua loja atende no
              salão, altere o ramo em{" "}
              <Link
                href="/painel/configuracoes/loja"
                className="font-semibold underline underline-offset-2 hover:text-amber-950"
              >
                Configurações › Loja
              </Link>
              .
            </p>
          </div>
        )}

        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              Mesas e salão
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Acompanhe a ocupação das mesas, lance pedidos no salão e feche a
              conta. Cada lançamento entra no Kanban com a origem Mesa ou
              Balcão, sem cobrança de entrega.
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            {isSuperAdmin && (
              <div>
                <label
                  htmlFor="mesas-estabelecimento"
                  className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Estabelecimento
                </label>
                <select
                  id="mesas-estabelecimento"
                  value={selectedId ?? ""}
                  onChange={(event) => select(event.target.value)}
                  disabled={isLoadingEst || establishments.length === 0}
                  className="h-11 min-w-56 rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none transition focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 disabled:opacity-60"
                >
                  {establishments.map((est) => (
                    <option key={est.id} value={est.id}>
                      {est.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void fetchTables()}
                disabled={!selectedId || isLoading}
                className="inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-800 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-50 sm:px-4"
              >
                <svg
                  aria-hidden="true"
                  className={`h-4 w-4 text-slate-500 ${isLoading ? "animate-spin" : ""}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  viewBox="0 0 24 24"
                >
                  <path d="M20 11a8 8 0 1 0-2.34 5.66M20 4v7h-7" />
                </svg>
                {isLoading ? "Atualizando…" : "Atualizar"}
              </button>

              <button
                type="button"
                onClick={() =>
                  setOrderTarget({ channel: "counter", table: null })
                }
                disabled={!selectedId}
                className="inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-yellow-400 px-3 text-sm font-bold text-slate-950 shadow-sm shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-500/60 disabled:cursor-not-allowed disabled:opacity-60 sm:px-4"
              >
                <svg
                  aria-hidden="true"
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  viewBox="0 0 24 24"
                >
                  <path d="M8 3h8a2 2 0 0 1 2 2v14l-3-2-3 2-3-2-3 2V5a2 2 0 0 1 2-2Z" />
                  <path d="M9 8h6M9 12h6" />
                </svg>
                Pedido no balcão
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-emerald-500"
              />
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Mesas livres
              </p>
            </div>
            <p className="mt-2 text-xl font-bold leading-none tabular-nums text-emerald-600 sm:text-2xl">
              {summary.livre}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
              />
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Ocupadas
              </p>
            </div>
            <p className="mt-2 text-xl font-bold leading-none tabular-nums text-amber-600 sm:text-2xl">
              {summary.ocupada}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-sky-500"
              />
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Fechando conta
              </p>
            </div>
            <p className="mt-2 text-xl font-bold leading-none tabular-nums text-sky-600 sm:text-2xl">
              {summary.fechando}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-slate-900"
              />
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Consumo aberto
              </p>
            </div>
            <p className="mt-2 text-xl font-bold leading-tight tabular-nums text-slate-900 sm:text-2xl">
              {currency(summary.openTotal)}
            </p>
            <p className="mt-1 text-[11px] tabular-nums text-slate-500">
              {summary.openOrders} pedido(s) em andamento
            </p>
          </div>
        </div>

        {feedback && (
          <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            {feedback}
          </p>
        )}
        {(error || estError) && (
          <p
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
          >
            {error ?? estError}
          </p>
        )}

        {!isWaiterMode && (
          <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-bold text-slate-900">
                  Cadastro de mesas
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Crie uma mesa por vez ou gere a numeração completa (“Mesa
                  01”, “Mesa 02”…).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateOpen((open) => !open)}
                aria-expanded={isCreateOpen}
                aria-controls="cadastro-mesas"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              >
                {isCreateOpen ? "Recolher" : "Expandir"}
                <svg
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 transition-transform ${isCreateOpen ? "rotate-180" : ""}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  viewBox="0 0 24 24"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>

            {isCreateOpen && (
              <div
                id="cadastro-mesas"
                className="grid gap-3 border-t border-slate-100 p-4 lg:grid-cols-2"
              >
                <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                  <label
                    htmlFor="mesa-label"
                    className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
                  >
                    Nova mesa
                  </label>
                  <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                    <input
                      id="mesa-label"
                      type="text"
                      value={newLabel}
                      onChange={(event) => setNewLabel(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleCreate();
                      }}
                      placeholder="Ex.: Mesa 01"
                      className="h-10 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCreate()}
                      disabled={!selectedId || isSaving}
                      className="inline-flex h-10 shrink-0 items-center justify-center rounded-lg bg-yellow-400 px-4 text-sm font-bold text-slate-950 shadow-sm shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-500/60 disabled:cursor-not-allowed disabled:opacity-70"
                    >
                      Adicionar mesa
                    </button>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Gerar em lote
                  </p>
                  <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                    <div className="min-w-0 flex-1">
                      <label htmlFor="mesa-prefix" className="sr-only">
                        Prefixo
                      </label>
                      <input
                        id="mesa-prefix"
                        type="text"
                        value={generatePrefix}
                        onChange={(event) => setGeneratePrefix(event.target.value)}
                        placeholder="Prefixo"
                        className="h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
                      />
                    </div>
                    <div className="w-full sm:w-24">
                      <label htmlFor="mesa-count" className="sr-only">
                        Quantidade
                      </label>
                      <input
                        id="mesa-count"
                        type="number"
                        min={1}
                        max={50}
                        value={generateCount}
                        onChange={(event) => setGenerateCount(event.target.value)}
                        placeholder="Qtd."
                        className="h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleGenerate()}
                      disabled={!selectedId || isSaving}
                      className="inline-flex h-10 shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Gerar mesas
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        <section>
          <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-slate-900">Salão</h2>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-600">
                {summary.total} mesa(s)
              </span>
            </div>
            <div
              role="group"
              aria-label="Filtrar mesas por status"
              className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1 shadow-sm"
            >
              {filterOptions.map((option) => {
                const isActive = statusFilter === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setStatusFilter(option.value)}
                    aria-pressed={isActive}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
                      isActive
                        ? "bg-slate-900 text-white shadow-sm"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {option.label}
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                        isActive
                          ? "bg-white/15 text-white"
                          : "bg-slate-100 text-slate-500"
                      }`}
                    >
                      {option.count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {isLoadingEst || (isLoading && tables.length === 0) ? (
            <p className="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500">
              Carregando mesas…
            </p>
          ) : tables.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
              {isWaiterMode
                ? "Nenhuma mesa cadastrada. Peça ao responsável pela loja para criar o salão."
                : "Nenhuma mesa cadastrada. Crie a primeira acima ou use “Gerar mesas” para montar o salão inteiro."}
            </p>
          ) : filteredTables.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center">
              <p className="text-sm text-slate-500">
                Nenhuma mesa com este status no momento.
              </p>
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className="mt-3 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              >
                Mostrar todas
              </button>
            </div>
          ) : (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {filteredTables.map((table) => {
                const meta = TABLE_STATUS_META[table.status];
                const isBusy = busyTableId === table.id;
                const openOrders = Number(table.open_orders) || 0;
                const openTotal = Number(table.open_total) || 0;
                // Pedidos já quitados individualmente na comanda da mesa.
                const paidTotal = Number(table.paid_total) || 0;
                const isSelected = selectedTableId === table.id;
                return (
                  <li
                    key={table.id}
                    className={`flex h-full flex-col rounded-2xl border bg-white p-4 shadow-sm transition ${
                      isSelected
                        ? "border-amber-400 ring-2 ring-amber-200"
                        : "border-slate-200/80 hover:border-slate-300 hover:shadow-md"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 truncate pt-0.5 text-sm font-bold text-slate-900">
                        {table.label}
                      </p>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-bold ${meta.className}`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${meta.dot}`}
                        />
                        {meta.label}
                      </span>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                      <div className="min-w-0">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                          Consumo
                        </p>
                        <p className="mt-0.5 truncate text-sm font-bold tabular-nums text-slate-900">
                          {currency(openTotal)}
                        </p>
                        <p className="mt-0.5 truncate text-[11px] tabular-nums text-slate-500">
                          {openOrders} pedido(s)
                        </p>
                      </div>
                      <div className="min-w-0 text-right">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                          Recebido
                        </p>
                        <p
                          className={`mt-0.5 truncate text-sm font-bold tabular-nums ${
                            paidTotal > 0 ? "text-emerald-600" : "text-slate-400"
                          }`}
                        >
                          {currency(paidTotal)}
                        </p>
                        {paidTotal > 0 && (
                          <p className="mt-0.5 truncate text-[11px] font-semibold tabular-nums text-amber-600">
                            falta {currency(Math.max(0, openTotal - paidTotal))}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-4">
                      <button
                        type="button"
                        onClick={() =>
                          setOrderTarget({ channel: "table", table })
                        }
                        disabled={isBusy}
                        className="inline-flex items-center justify-center rounded-lg bg-yellow-400 px-2.5 py-1.5 text-xs font-bold text-slate-950 shadow-sm shadow-yellow-400/30 transition hover:bg-yellow-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-500/60 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Lançar pedido
                      </button>

                      <button
                        type="button"
                        onClick={() => selectTable(table)}
                        className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                      >
                        Comanda
                      </button>

                      <button
                        type="button"
                        onClick={() => setQrTarget(table)}
                        className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                      >
                        QR Code
                      </button>

                      {table.status === "ocupada" && (
                        <button
                          type="button"
                          onClick={() => void runAction(table, "request_bill")}
                          disabled={isBusy}
                          className="inline-flex items-center justify-center rounded-lg border border-sky-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-sky-700 transition hover:bg-sky-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Pedir conta
                        </button>
                      )}

                      {table.status === "fechando" && (
                        <button
                          type="button"
                          onClick={() => void runAction(table, "reopen")}
                          disabled={isBusy}
                          className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Reabrir
                        </button>
                      )}

                      {table.status !== "livre" && (
                        <button
                          type="button"
                          onClick={() => {
                            selectTable(table);
                            setPaymentInitialMethod("dinheiro");
                            setPaymentTarget(table);
                          }}
                          disabled={isBusy}
                          className="inline-flex items-center justify-center rounded-lg border border-violet-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-violet-700 transition hover:bg-violet-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Receber / dividir
                        </button>
                      )}

                      {table.status !== "livre" && (
                        <button
                          type="button"
                          onClick={() => {
                            selectTable(table);
                            void handleCloseBill(table);
                          }}
                          disabled={isBusy}
                          className="inline-flex items-center justify-center rounded-lg border border-emerald-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isBusy ? "Fechando…" : "Fechar conta"}
                        </button>
                      )}

                      {table.status === "livre" && !isWaiterMode && (
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(table)}
                          disabled={isBusy}
                          className="ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium text-slate-400 transition hover:bg-red-50 hover:text-red-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400/40 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <svg
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            viewBox="0 0 24 24"
                          >
                            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
                          </svg>
                          Excluir
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {selectedTable && (
          <TableComandaDrawer
            table={selectedTable}
            session={session}
            establishmentName={establishmentName}
            isLoading={isLoadingSession}
            error={sessionError}
            busyOrderId={busyOrderId}
            isClosingBill={busyTableId === selectedTable.id}
            canManageTable={!isWaiterMode}
            renameDraft={renameDraft}
            onRenameDraftChange={setRenameDraft}
            onRename={() => void handleRename()}
            onTogglePayment={(order, paymentMethod) =>
              void handleTogglePayment(order, paymentMethod)
            }
            onCloseBill={(paymentMethod) =>
              void handleCloseBill(selectedTable, paymentMethod)
            }
            onOpenPayment={() => {
              setPaymentInitialMethod("dinheiro");
              setPaymentTarget(selectedTable);
            }}
            onAddOrder={() =>
              setOrderTarget({ channel: "table", table: selectedTable })
            }
            onRefresh={() => void fetchSession(selectedTable.id)}
            onClose={() => selectTable(null)}
          />
        )}

        {paymentTarget && selectedTable?.id === paymentTarget.id && session && (
          <TablePaymentModal
            table={paymentTarget}
            orders={session.orders}
            openTotal={session.open_total}
            paidTotal={session.paid_total}
            itemPayments={session.item_payments ?? []}
            establishmentName={establishmentName}
            serviceFeePercent={session.service_fee_percent ?? 0}
            serviceFeeTotal={session.service_fee_total ?? 0}
            initialMethod={paymentInitialMethod}
            busy={busyTableId === paymentTarget.id || isLoadingSession}
            onClose={() => setPaymentTarget(null)}
            onPaid={async (message, settled) => {
              setFeedback(message);
              setError(null);
              await fetchTables();
              if (settled) {
                setPaymentTarget(null);
                selectTable(null);
              } else if (selectedTableId) {
                await fetchSession(selectedTableId);
              }
            }}
          />
        )}
      </main>

      {qrTarget && (
        <TableQrModal
          table={qrTarget}
          slug={establishmentSlug}
          establishmentName={establishmentName}
          onClose={() => setQrTarget(null)}
        />
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="mesa-delete-title"
            className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl"
          >
            <h2
              id="mesa-delete-title"
              className="text-sm font-bold text-slate-900"
            >
              Excluir mesa
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              A mesa “{deleteTarget.label}” será removida do salão. Pedidos
              antigos continuam no histórico com o nome da mesa.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-xl border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void handleDelete()}
                disabled={busyTableId === deleteTarget.id}
                className="rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyTableId === deleteTarget.id ? "Excluindo…" : "Excluir"}
              </button>
            </div>
          </div>
        </div>
      )}

      {orderTarget && selectedId && (
        <InStoreOrderModal
          establishmentId={selectedId}
          channel={orderTarget.channel}
          table={orderTarget.table}
          showHalfAndHalf={businessProfile.showHalfAndHalf}
          observationPlaceholder={businessProfile.observationPlaceholder}
          onClose={() => setOrderTarget(null)}
          onCreated={handleOrderCreated}
        />
      )}
    </div>
  );
}

