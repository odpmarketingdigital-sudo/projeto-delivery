"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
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
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? "Falha ao carregar a comanda.");
      setSession({
        orders: data.orders ?? [],
        open_orders: Number(data.open_orders) || 0,
        open_total: Number(data.open_total) || 0,
        paid_total: Number(data.paid_total) || 0,
        unpaid_total: Number(data.unpaid_total) || 0,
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
   * “Fechar conta” acionado pela gaveta da comanda: finaliza os pedidos abertos
   * (`PUT /api/tables { action: "close" }`) gravando a forma de pagamento
   * escolhida no que ainda estava pendente e devolve o operador ao salão.
   */
  const handleCloseBill = useCallback(
    async (table: RestaurantTable, paymentMethod: InStorePaymentMethod) => {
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

          <div className="flex flex-wrap items-end gap-3">
            {isSuperAdmin && (
              <div>
                <label
                  htmlFor="mesas-estabelecimento"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Estabelecimento
                </label>
                <select
                  id="mesas-estabelecimento"
                  value={selectedId ?? ""}
                  onChange={(event) => select(event.target.value)}
                  disabled={isLoadingEst || establishments.length === 0}
                  className="min-w-56 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500 disabled:opacity-60"
                >
                  {establishments.map((est) => (
                    <option key={est.id} value={est.id}>
                      {est.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              onClick={() => void fetchTables()}
              disabled={!selectedId || isLoading}
              className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isLoading ? "Atualizando…" : "Atualizar"}
            </button>

            <button
              type="button"
              onClick={() =>
                setOrderTarget({ channel: "counter", table: null })
              }
              disabled={!selectedId}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span aria-hidden="true">🧾</span>
              Pedido no balcão
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Mesas livres
            </p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-emerald-600">
              {summary.livre}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Ocupadas
            </p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-amber-600">
              {summary.ocupada}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Fechando conta
            </p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-sky-600">
              {summary.fechando}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Consumo aberto
            </p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
              {currency(summary.openTotal)}
            </p>
            <p className="text-xs text-slate-500">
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
          <section className="rounded-xl border border-slate-200 bg-white p-4">
            <h2 className="text-sm font-bold text-slate-900">Cadastro de mesas</h2>
            <p className="mt-1 text-xs text-slate-500">
              O salão começa vazio: crie uma mesa por vez ou gere a numeração
              completa de uma vez (“Mesa 01”, “Mesa 02”…).
            </p>

            <div className="mt-3 flex flex-col gap-3 lg:flex-row lg:items-end">
              <div className="flex-1">
                <label
                  htmlFor="mesa-label"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Nova mesa
                </label>
                <input
                  id="mesa-label"
                  type="text"
                  value={newLabel}
                  onChange={(event) => setNewLabel(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreate();
                  }}
                  placeholder="Ex.: Mesa 01"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleCreate()}
                disabled={!selectedId || isSaving}
                className="rounded-xl bg-yellow-400 px-4 py-2.5 text-sm font-bold text-slate-950 shadow-md shadow-yellow-400/30 transition hover:bg-yellow-300 disabled:cursor-not-allowed disabled:opacity-70"
              >
                Adicionar mesa
              </button>
            </div>

            <div className="mt-4 flex flex-col gap-3 border-t border-slate-100 pt-4 lg:flex-row lg:items-end">
              <div className="w-full lg:w-32">
                <label
                  htmlFor="mesa-prefix"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Prefixo
                </label>
                <input
                  id="mesa-prefix"
                  type="text"
                  value={generatePrefix}
                  onChange={(event) => setGeneratePrefix(event.target.value)}
                  placeholder="Mesa"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500"
                />
              </div>
              <div className="w-full lg:w-28">
                <label
                  htmlFor="mesa-count"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Quantidade
                </label>
                <input
                  id="mesa-count"
                  type="number"
                  min={1}
                  max={50}
                  value={generateCount}
                  onChange={(event) => setGenerateCount(event.target.value)}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleGenerate()}
                disabled={!selectedId || isSaving}
                className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Gerar mesas
              </button>
            </div>
          </section>
        )}

        <section>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900">Salão</h2>
            <span className="text-xs text-slate-500">
              {summary.total} mesa(s) cadastrada(s)
            </span>
          </div>

          {isLoadingEst || (isLoading && tables.length === 0) ? (
            <p className="text-sm text-slate-600">Carregando mesas…</p>
          ) : tables.length === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-300 px-4 py-10 text-center text-sm text-slate-500">
              {isWaiterMode
                ? "Nenhuma mesa cadastrada. Peça ao responsável pela loja para criar o salão."
                : "Nenhuma mesa cadastrada. Crie a primeira acima ou use “Gerar mesas” para montar o salão inteiro."}
            </p>
          ) : (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {tables.map((table) => {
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
                    className={`rounded-xl border bg-white p-4 transition ${
                      isSelected
                        ? "border-amber-400 ring-2 ring-amber-200"
                        : "border-slate-200"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-bold text-slate-900">
                          {table.label}
                        </p>
                        <p className="text-xs text-slate-500">
                          {openOrders} pedido(s) · {currency(openTotal)}
                        </p>
                        {paidTotal > 0 && (
                          <p className="text-[11px] font-semibold text-emerald-600">
                            Recebido {currency(paidTotal)} · a receber{" "}
                            {currency(Math.max(0, openTotal - paidTotal))}
                          </p>
                        )}
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${meta.className}`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${meta.dot}`}
                        />
                        {meta.label}
                      </span>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setOrderTarget({ channel: "table", table })
                        }
                        disabled={isBusy}
                        className="rounded-lg bg-amber-400 px-2.5 py-1.5 text-xs font-bold text-slate-950 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Lançar pedido
                      </button>

                      <button
                        type="button"
                        onClick={() => selectTable(table)}
                        className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
                      >
                        Comanda
                      </button>

                      <button
                        type="button"
                        onClick={() => setQrTarget(table)}
                        className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
                      >
                        QR Code
                      </button>

                      {table.status === "ocupada" && (
                        <button
                          type="button"
                          onClick={() => void runAction(table, "request_bill")}
                          disabled={isBusy}
                          className="rounded-lg border border-sky-300 px-2.5 py-1.5 text-xs font-semibold text-sky-700 transition hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Pedir conta
                        </button>
                      )}

                      {table.status === "fechando" && (
                        <button
                          type="button"
                          onClick={() => void runAction(table, "reopen")}
                          disabled={isBusy}
                          className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          Reabrir
                        </button>
                      )}

                      {table.status !== "livre" && (
                        <button
                          type="button"
                          onClick={() => void runAction(table, "close")}
                          disabled={isBusy}
                          className="rounded-lg border border-emerald-300 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isBusy ? "Fechando…" : "Fechar conta"}
                        </button>
                      )}

                      {table.status === "livre" && !isWaiterMode && (
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(table)}
                          disabled={isBusy}
                          className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-500 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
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
            onAddOrder={() =>
              setOrderTarget({ channel: "table", table: selectedTable })
            }
            onRefresh={() => void fetchSession(selectedTable.id)}
            onClose={() => selectTable(null)}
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
          onClose={() => setOrderTarget(null)}
          onCreated={handleOrderCreated}
        />
      )}
    </div>
  );
}

