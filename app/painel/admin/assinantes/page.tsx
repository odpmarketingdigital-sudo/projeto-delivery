"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useAuth } from "@/context/AuthContext";
import { copyTextToClipboard } from "@/lib/clipboard";
import {
  MANUAL_PLAN_OPTIONS,
  TRIAL_EXTENSION_DAYS,
  extendSubscriptionDate,
  type SubscriptionStatus,
} from "@/lib/subscriptions";

/** Tamanho da página (o teto da API é 50). */
const PAGE_SIZE = 20;

/** Linha devolvida por `GET /api/admin/subscriptions`. */
interface SubscriberRow {
  id: string;
  name: string | null;
  owner_name: string | null;
  email: string | null;
  phone: string | null;
  whatsapp: string | null;
  status: string | null;
  subscription_status: SubscriptionStatus | null;
  trial_ends_at: string | null;
  plan_id: string | null;
  subscription_id: string | null;
  customer_payment_id: string | null;
  created_at: string | null;
}

/** Metadados de paginação da API. */
interface Pagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

interface SubscribersResponse {
  establishments: SubscriberRow[];
  pagination: Pagination;
  schemaPending?: boolean;
}

type StatusFilter = "todos" | SubscriptionStatus;

/** Ações rápidas suportadas por `PATCH /api/admin/subscriptions`. */
type RowAction = "activate" | "unblock" | "extend_trial" | "cancel";

const STATUS_OPTIONS: { value: StatusFilter; label: string }[] = [
  { value: "todos", label: "Todos os status" },
  { value: "active", label: "Ativo" },
  { value: "trialing", label: "Em período de testes" },
  { value: "past_due", label: "Inadimplente" },
  { value: "canceled", label: "Cancelado" },
];

/** Badges por status: verde, azul, amarelo e vermelho. */
const STATUS_BADGES: Record<
  SubscriptionStatus,
  { label: string; className: string; dotClassName: string }
> = {
  active: {
    label: "Ativo",
    className: "border-emerald-200 bg-emerald-100 text-emerald-700",
    dotClassName: "bg-emerald-400",
  },
  trialing: {
    label: "Em Teste",
    className: "border-sky-300 bg-sky-100 text-sky-700",
    dotClassName: "bg-sky-400",
  },
  past_due: {
    label: "Inadimplente",
    className: "border-amber-300 bg-amber-100 text-amber-600",
    dotClassName: "bg-yellow-400",
  },
  canceled: {
    label: "Cancelado",
    className: "border-red-300 bg-red-100 text-red-600",
    dotClassName: "bg-red-400",
  },
};

/** Converte um ISO em `dd/mm/aaaa` (null quando ausente/inválido). */
function formatDate(iso?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleDateString("pt-BR");
}

/** Dias restantes até a data (negativo quando já venceu). */
function daysUntil(iso?: string | null): number | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  return Math.ceil((date.getTime() - Date.now()) / 86_400_000);
}

/**
 * `true` quando a loja está bloqueada manualmente.
 *
 * O bloqueio do Super Admin grava `subscription_status = 'canceled'` (mesmo
 * valor do cancelamento pelo gateway) — é esse status que o paywall usa para
 * tirar o painel e a vitrine do ar.
 */
function isBlockedRow(row: SubscriberRow): boolean {
  return row.subscription_status === "canceled";
}

/**
 * `true` quando o vencimento atual ainda está no futuro, ou seja, existe
 * período pago/testado a ser devolvido por um "Desbloquear".
 */
function hasCoveredPeriod(iso?: string | null): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > Date.now();
}

/** Link do WhatsApp a partir do número cadastrado (somente dígitos). */
function whatsappHref(row: SubscriberRow): string | null {
  const raw = row.whatsapp || row.phone;
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 10) return null;
  return `https://wa.me/${digits.startsWith("55") ? digits : `55${digits}`}`;
}

/**
 * Telefone legível na coluna "WhatsApp": `(11) 95441-0018`.
 *
 * O número é salvo só com dígitos (`lib/registration.ts`), às vezes com o DDI
 * 55 na frente — nesse caso ele é removido antes de formatar. Valores fora dos
 * tamanhos esperados (10/11 dígitos) aparecem como cadastrados.
 */
function formatPhoneLabel(phone: string): string {
  let digits = phone.replace(/\D/g, "");
  // 13 dígitos = DDI 55 + DDD + 9 dígitos (celular). Remove o DDI.
  if (digits.length > 11 && digits.startsWith("55")) {
    digits = digits.slice(2);
  }
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }
  return phone;
}

/** Rótulo/data exibido na coluna "Vencimento / Fim do Trial". */
function expiryInfo(row: SubscriberRow): { label: string; date: string | null } {
  const date = formatDate(row.trial_ends_at);

  if (row.subscription_status === "active") {
    return { label: "Vence em", date };
  }

  if (row.subscription_status === "canceled") {
    return { label: "Encerrado em", date };
  }

  if (row.subscription_status === "past_due") {
    return { label: "Venceu em", date };
  }

  return { label: "Trial até", date };
}

/**
 * Controle de assinantes (`/painel/admin/assinantes`).
 *
 * Exclusiva do Super Admin. Lista todas as lojas com os dados de cobrança e
 * permite ações manuais via `PATCH /api/admin/subscriptions`:
 *  - "Ativar plano": abre as opções de 30 dias, 6 meses (180 dias) e 1 ano
 *    (365 dias), cada uma com a data de vencimento resultante;
 *  - "Desbloquear": aparece no lugar de "Ativar plano" quando a loja está
 *    `canceled` (fluxo de bloqueio do Super Admin);
 *  - "Trial +15 dias": prorroga o trial mantendo `trialing`;
 *  - "Bloquear": `canceled` (o paywall bloqueia o painel da loja).
 *
 * O ícone de lixeira remove a loja definitivamente (pedidos, cardápio,
 * clientes, cupons etc.) via `DELETE /api/admin/delete-establishment`, sempre
 * depois de digitar o nome exato do estabelecimento.
 *
 * Cada linha mostra o `establishment_id` completo abaixo do e-mail (com botão
 * de cópia): é o identificador que o suporte usa para localizar a loja no
 * banco. Todas as ações continuam sendo as mesmas — a tela só organiza melhor
 * as colunas (telefone formatado, badges e botões em linha única).
 *
 * Busca, filtro de status e paginação são resolvidos na API (server-side).
 */
export default function AdminAssinantesPage() {
  const { currentUser } = useAuth();
  const isSuperAdmin = currentUser?.role === "super_admin";

  const [rows, setRows] = useState<SubscriberRow[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    pageSize: PAGE_SIZE,
    total: 0,
    totalPages: 0,
  });

  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("todos");
  const [page, setPage] = useState(1);
  // Incrementado quando o filtro muda sem alterar `page` (ex.: F5 manual).
  const [reloadKey, setReloadKey] = useState(0);

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [schemaPending, setSchemaPending] = useState(false);

  // Chave `${id}:${action}` da ação em andamento (desabilita os botões da linha).
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  /** Linha do modal "Ativar plano"/"Desbloquear". */
  const [planTarget, setPlanTarget] = useState<SubscriberRow | null>(null);
  /** Duração em andamento no modal (dias) — exibe o spinner da opção. */
  const [pendingDays, setPendingDays] = useState<number | null>(null);
  /** Linha do modal de bloqueio. */
  const [blockTarget, setBlockTarget] = useState<SubscriberRow | null>(null);
  /** Linha do modal de exclusão definitiva. */
  const [deleteTarget, setDeleteTarget] = useState<SubscriberRow | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /** ID da loja recém-copiado (feedback "Copiado!" no botão da linha). */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Cancela o timer do aviso "Copiado!" ao desmontar a tela.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  /** Consulta paginada na API (search/filtro/ordem resolvidos no servidor). */
  const fetchSubscribers = useCallback(
    async (targetPage: number) => {
      const params = new URLSearchParams({
        page: String(targetPage),
        pageSize: String(PAGE_SIZE),
      });

      if (search) params.set("search", search);
      if (statusFilter !== "todos") params.set("status", statusFilter);

      const res = await fetch(
        `/api/admin/subscriptions?${params.toString()}`,
        { cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(
          data.error || "Não foi possível carregar os assinantes."
        );
      }

      return data as SubscribersResponse;
    },
    [search, statusFilter]
  );

  // Carrega a página atual sempre que a busca/filtro/página mudam.
  useEffect(() => {
    let active = true;

    (async () => {
      setIsLoading(true);
      try {
        const data = await fetchSubscribers(page);
        if (!active) return;
        setRows(data.establishments);
        setPagination(data.pagination);
        setSchemaPending(Boolean(data.schemaPending));
        setLoadError(null);
      } catch (error) {
        if (!active) return;
        setLoadError(
          error instanceof Error
            ? error.message
            : "Não foi possível carregar os assinantes."
        );
      } finally {
        if (active) setIsLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [fetchSubscribers, page, reloadKey]);

  /** Aplica a busca digitada (sempre voltando para a primeira página). */
  const handleSearch = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSearch(searchInput.trim());
      setPage(1);
      setReloadKey((key) => key + 1);
    },
    [searchInput]
  );

  /** Limpa busca e filtro de status. */
  const clearFilters = useCallback(() => {
    setSearchInput("");
    setSearch("");
    setStatusFilter("todos");
    setPage(1);
    setReloadKey((key) => key + 1);
  }, []);

  /** Troca o filtro de status (resetando a paginação). */
  const handleStatusChange = useCallback((value: StatusFilter) => {
    setStatusFilter(value);
    setPage(1);
    setReloadKey((key) => key + 1);
  }, []);

  /**
   * Executa uma ação manual (`PATCH /api/admin/subscriptions`) e recarrega a
   * lista. Devolve `true` quando a API confirmou a mudança — usado pelos modais
   * para se fecharem apenas em caso de sucesso.
   *
   * `extra` carrega campos adicionais aceitos pela rota; hoje só `days`, a
   * duração escolhida em "Ativar plano" (30 dias, 6 meses ou 1 ano).
   */
  const runAction = useCallback(
    async (
      row: SubscriberRow,
      action: RowAction,
      extra?: { days?: number }
    ): Promise<boolean> => {
      const key = `${row.id}:${action}`;
      setPendingKey(key);
      setActionError(null);
      setNotice(null);

      try {
        const res = await fetch("/api/admin/subscriptions", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: row.id, action, ...extra }),
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          throw new Error(
            data.error || "Não foi possível atualizar a assinatura."
          );
        }

        setNotice(data.message ?? "Assinatura atualizada.");

        const refreshed = await fetchSubscribers(page);

        // A ação pode remover a única linha da página (ex.: filtro "Ativo" +
        // cancelamento): volta uma página para não exibir vazio.
        if (refreshed.establishments.length === 0 && page > 1) {
          setPage(page - 1);
        } else {
          setRows(refreshed.establishments);
          setPagination(refreshed.pagination);
        }

        return true;
      } catch (error) {
        setActionError(
          error instanceof Error
            ? error.message
            : "Não foi possível atualizar a assinatura."
        );
        return false;
      } finally {
        setPendingKey(null);
      }
    },
    [fetchSubscribers, page]
  );

  /** Ativa o plano pela duração escolhida no modal (30 dias/6 meses/1 ano). */
  const handlePlanSelect = useCallback(
    async (days: number) => {
      if (!planTarget) return;

      setPendingDays(days);
      const ok = await runAction(planTarget, "activate", { days });
      setPendingDays(null);

      if (ok) setPlanTarget(null);
    },
    [planTarget, runAction]
  );

  /**
   * "Desbloquear" sem escolher duração: devolve o acesso até o vencimento
   * atual. A API recusa quando essa data já passou — nesse caso o Super Admin
   * precisa ativar um plano, então o modal mantém as três opções habilitadas.
   */
  const handleUnblock = useCallback(async () => {
    if (!planTarget) return;

    const ok = await runAction(planTarget, "unblock");
    if (ok) setPlanTarget(null);
  }, [planTarget, runAction]);

  /** Exclui a loja (e a conta de acesso) permanentemente. */
  const handleDelete = useCallback(async () => {
    if (!deleteTarget || isDeleting) return;

    setIsDeleting(true);
    setDeleteError(null);
    setActionError(null);

    try {
      const res = await fetch("/api/admin/delete-establishment", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: deleteTarget.id }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data.error || "Não foi possível excluir a loja.");
      }

      const deletedName = deleteTarget.name?.trim() || "Estabelecimento";
      setDeleteTarget(null);
      setNotice(`${deletedName} foi excluído definitivamente.`);

      const refreshed = await fetchSubscribers(page);

      // A exclusão pode esvaziar a página atual: volta uma para não exibir vazio.
      if (refreshed.establishments.length === 0 && page > 1) {
        setPage(page - 1);
      } else {
        setRows(refreshed.establishments);
        setPagination(refreshed.pagination);
      }
    } catch (error) {
      setDeleteError(
        error instanceof Error
          ? error.message
          : "Não foi possível excluir a loja."
      );
    } finally {
      setIsDeleting(false);
    }
  }, [deleteTarget, fetchSubscribers, isDeleting, page]);

  const hasFilters = search.length > 0 || statusFilter !== "todos";

  /**
   * Copia o `establishment_id` completo da linha — é o identificador que o
   * suporte usa para consultar a loja no banco. O feedback "Copiado!" fica no
   * próprio botão por 2s.
   */
  const handleCopyId = useCallback(async (id: string) => {
    try {
      await copyTextToClipboard(id);
      setCopiedId(id);
      if (copyTimerRef.current != null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // Navegadores sem Clipboard API (ex.: contexto não seguro).
    }
  }, []);

  return (
    <div className="flex flex-1 flex-col text-slate-900">
      <AdminHeader establishmentId={null} isSuperAdmin={isSuperAdmin} />

      <main className="overflow-x-hidden px-4 py-8 sm:px-6 lg:px-10">
        <div className="mx-auto max-w-7xl">
          <header className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <nav className="mb-3 flex flex-wrap items-center gap-3 text-sm font-semibold">
                <Link
                  href="/painel/admin"
                  className="text-slate-600 transition hover:text-slate-900"
                >
                  ← Estabelecimentos
                </Link>
                <span aria-hidden="true" className="text-slate-600">
                  |
                </span>
                <Link
                  href="/painel/admin/configuracoes"
                  className="text-amber-600 transition hover:text-amber-700"
                >
                  Preço do plano
                </Link>
                <span aria-hidden="true" className="text-slate-600">
                  |
                </span>
                <Link
                  href="/painel/admin/cupons"
                  className="text-slate-600 transition hover:text-slate-900"
                >
                  Cupons de assinatura
                </Link>
              </nav>

              <h1 className="text-3xl font-bold tracking-tight text-slate-900">
                Assinantes
              </h1>
              <p className="mt-1 max-w-2xl text-sm text-slate-600">
                Acompanhe a cobrança de cada loja e libere, prorrogue ou bloqueie
                o acesso manualmente (Pix direto, dinheiro ou cortesia).
              </p>
            </div>

            <Link
              href="/painel/admin/configuracoes"
              className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-bold text-amber-700 transition hover:bg-amber-100"
            >
              Configurar preço
            </Link>
          </header>

          {/* Filtros: busca + status */}
          <section className="mb-5 flex flex-col gap-3 lg:flex-row lg:items-center">
            <form onSubmit={handleSearch} className="flex flex-1 gap-2">
              <div className="relative flex-1">
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z"
                  />
                </svg>
                <input
                  type="search"
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="Buscar por loja, responsável ou e-mail..."
                  aria-label="Buscar assinantes"
                  className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pl-10 pr-3 text-sm text-slate-900 placeholder-gray-500 outline-none transition focus:border-amber-500"
                />
              </div>
              <button
                type="submit"
                className="shrink-0 rounded-xl bg-slate-100 px-4 py-2.5 text-sm font-bold text-slate-900 transition hover:bg-slate-200"
              >
                Buscar
              </button>
            </form>

            <select
              aria-label="Filtrar por status da assinatura"
              value={statusFilter}
              onChange={(event) =>
                handleStatusChange(event.target.value as StatusFilter)
              }
              className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:border-amber-500 lg:w-56"
            >
              {STATUS_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            {hasFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="shrink-0 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100"
              >
                Limpar filtros
              </button>
            )}
          </section>

          {schemaPending && (
            <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
              As colunas de assinatura ainda não existem no banco. Execute a
              migração{" "}
              <code className="font-mono text-xs">
                20261110000012_add_subscriptions_to_establishments.sql
              </code>{" "}
              para habilitar o controle de status e vencimento.
            </p>
          )}

          {actionError && (
            <div
              role="alert"
              className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3"
            >
              <p className="text-sm font-medium text-red-700">{actionError}</p>
              <button
                type="button"
                onClick={() => setActionError(null)}
                aria-label="Fechar aviso de erro"
                className="text-red-600 transition hover:text-red-700"
              >
                ✕
              </button>
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3"
            >
              <p className="text-sm font-medium text-emerald-700">{notice}</p>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Fechar aviso"
                className="text-emerald-700 transition hover:text-emerald-700"
              >
                ✕
              </button>
            </div>
          )}

          {isLoading ? (
            <div className="space-y-2" aria-busy="true" aria-live="polite">
              {Array.from({ length: 5 }).map((_, index) => (
                <div
                  key={index}
                  className="h-16 animate-pulse rounded-xl border border-slate-200 bg-white"
                />
              ))}
            </div>
          ) : loadError ? (
            <div className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center">
              <p className="text-sm font-semibold text-red-700">{loadError}</p>
              <button
                type="button"
                onClick={() => setReloadKey((key) => key + 1)}
                className="mt-4 rounded-xl border border-red-300 px-4 py-2 text-sm font-bold text-red-700 transition hover:bg-red-100"
              >
                Tentar novamente
              </button>
            </div>
          ) : rows.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center">
              <p className="text-base font-semibold text-slate-900">
                {hasFilters
                  ? "Nenhum assinante encontrado"
                  : "Nenhuma loja cadastrada"}
              </p>
              <p className="mt-1 text-sm text-slate-600">
                {hasFilters
                  ? "Ajuste a busca ou o filtro de status para ver outros resultados."
                  : "As lojas aparecem aqui assim que o cadastro é concluído."}
              </p>
              {hasFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-4 rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-100"
                >
                  Limpar filtros
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1000px] text-left text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 font-semibold"
                      >
                        Loja
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 font-semibold"
                      >
                        Responsável
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 font-semibold"
                      >
                        WhatsApp
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 font-semibold"
                      >
                        Status
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 font-semibold"
                      >
                        Vencimento / Trial
                      </th>
                      <th
                        scope="col"
                        className="whitespace-nowrap px-4 py-3 text-right font-semibold"
                      >
                        Ações
                      </th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-slate-200">
                    {rows.map((row) => {
                      const status = row.subscription_status;
                      const badge = status ? STATUS_BADGES[status] : null;
                      const expiry = expiryInfo(row);
                      const remaining = daysUntil(row.trial_ends_at);
                      const wa = whatsappHref(row);
                      const phoneLabel = row.whatsapp || row.phone;
                      const phoneText = phoneLabel
                        ? formatPhoneLabel(phoneLabel)
                        : null;
                      const isPending = (action: RowAction) =>
                        pendingKey === `${row.id}:${action}`;
                      const isRowPending =
                        pendingKey?.startsWith(`${row.id}:`) ?? false;
                      const blocked = isBlockedRow(row);

                      return (
                        <tr
                          key={row.id}
                          className="align-middle transition hover:bg-slate-50"
                        >
                          <td className="px-4 py-3">
                            <p className="font-semibold text-slate-900">
                              {row.name || "—"}
                            </p>
                            <p className="mt-0.5 text-xs text-slate-500">
                              {row.email || "sem e-mail"}
                            </p>
                            {/* ID completo (`establishment_id`): é o que o
                                suporte usa para localizar a loja no banco. O
                                botão copia o UUID inteiro. */}
                            <div className="mt-1 flex items-start gap-1.5">
                              <code
                                title={row.id}
                                className="font-mono text-[11px] leading-4 text-slate-400 break-all"
                              >
                                {row.id}
                              </code>
                              <button
                                type="button"
                                onClick={() => void handleCopyId(row.id)}
                                title="Copiar o ID completo da loja"
                                aria-label={`Copiar o ID da loja ${
                                  row.name || row.id
                                }`}
                                className="shrink-0 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-bold text-slate-500 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                              >
                                {copiedId === row.id ? "Copiado!" : "Copiar"}
                              </button>
                            </div>
                          </td>

                          <td className="px-4 py-3 text-slate-700">
                            {row.owner_name || "—"}
                          </td>

                          <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                            {phoneText ? (
                              wa ? (
                                <a
                                  href={wa}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="Abrir conversa no WhatsApp"
                                  className="font-medium text-emerald-700 transition hover:text-emerald-700"
                                >
                                  {phoneText}
                                </a>
                              ) : (
                                <span className="text-slate-700">
                                  {phoneText}
                                </span>
                              )
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-4 py-3">
                            {badge ? (
                              <>
                                <span
                                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-bold uppercase leading-none tracking-wide ${badge.className}`}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 rounded-full ${badge.dotClassName}`}
                                  />
                                  {badge.label}
                                </span>
                                <p className="mt-1.5 whitespace-nowrap text-xs text-slate-500">
                                  {status === "trialing" &&
                                  remaining !== null &&
                                  remaining >= 0
                                    ? `${remaining} ${
                                        remaining === 1
                                          ? "dia restante"
                                          : "dias restantes"
                                      }`
                                    : status === "active"
                                      ? "Assinatura em dia"
                                      : status === "past_due"
                                        ? "Pagamento não identificado"
                                        : "Acesso bloqueado"}
                                </p>
                              </>
                            ) : (
                              <span className="inline-flex items-center whitespace-nowrap rounded-full border border-slate-300 bg-slate-100 px-2.5 py-1 text-[11px] font-bold uppercase leading-none tracking-wide text-slate-600">
                                Sem assinatura
                              </span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-4 py-3">
                            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                              {expiry.label}
                            </p>
                            <p className="mt-0.5 font-semibold tabular-nums text-slate-800">
                              {expiry.date ?? "—"}
                            </p>
                          </td>

                          <td className="whitespace-nowrap px-4 py-3">
                            <div className="flex flex-nowrap items-center justify-end gap-1.5">
                              {/* Ativar plano: abre as durações (30 dias, 6 meses
                                  e 1 ano). Em loja bloqueada vira "Desbloquear". */}
                              <button
                                type="button"
                                onClick={() => {
                                  setActionError(null);
                                  setPlanTarget(row);
                                }}
                                disabled={isRowPending}
                                title={
                                  blocked
                                    ? "Escolha por quanto tempo liberar o acesso da loja"
                                    : "Ativar o plano por 30 dias, 6 meses ou 1 ano"
                                }
                                className="whitespace-nowrap rounded-lg bg-emerald-100 px-2 py-1.5 text-xs font-bold text-emerald-700 transition hover:bg-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {blocked ? "Desbloquear" : "Ativar plano"}
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  void runAction(row, "extend_trial")
                                }
                                disabled={isRowPending}
                                title={`Prorrogar o período de testes por ${TRIAL_EXTENSION_DAYS} dias`}
                                className="whitespace-nowrap rounded-lg bg-sky-100 px-2 py-1.5 text-xs font-bold text-sky-700 transition hover:bg-sky-200 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {isPending("extend_trial")
                                  ? "Prorrogando..."
                                  : `Trial +${TRIAL_EXTENSION_DAYS} dias`}
                              </button>

                              {/* Bloquear só aparece quando há acesso para
                                  bloquear — evita duplicar com "Cancelar". */}
                              {!blocked && (
                                <button
                                  type="button"
                                  onClick={() => setBlockTarget(row)}
                                  disabled={isRowPending}
                                  title="Bloquear o acesso da loja imediatamente"
                                  className="whitespace-nowrap rounded-lg bg-red-100 px-2 py-1.5 text-xs font-bold text-red-600 transition hover:bg-red-200 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  Bloquear
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => {
                                  setDeleteError(null);
                                  setDeleteTarget(row);
                                }}
                                disabled={isRowPending}
                                aria-label={`Excluir ${
                                  row.name || "estabelecimento"
                                } definitivamente`}
                                title="Excluir estabelecimento (remoção definitiva)"
                                className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <TrashIcon />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-col items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 sm:flex-row">
                <p className="text-xs text-slate-500">
                  {pagination.total === 1
                    ? "1 assinante"
                    : `${pagination.total} assinantes`}
                  {" · "}
                  página {pagination.page} de {Math.max(pagination.totalPages, 1)}
                </p>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                    disabled={isLoading || pagination.page <= 1}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    ← Anterior
                  </button>
                  <button
                    type="button"
                    onClick={() => setPage((current) => current + 1)}
                    disabled={
                      isLoading || pagination.page >= pagination.totalPages
                    }
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Próxima →
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Confirmação de bloqueio */}
      {blockTarget && (
        <BlockSubscriberModal
          row={blockTarget}
          isBusy={pendingKey !== null}
          onCancel={() => setBlockTarget(null)}
          onConfirm={() => {
            const target = blockTarget;
            setBlockTarget(null);
            void runAction(target, "cancel");
          }}
        />
      )}

      {/* Ativar plano / Desbloquear */}
      {planTarget && (
        <ActivatePlanModal
          row={planTarget}
          pendingDays={pendingDays}
          isUnblocking={pendingKey === `${planTarget.id}:unblock`}
          error={actionError}
          onSelectDays={(days) => void handlePlanSelect(days)}
          onUnblock={() => void handleUnblock()}
          onClose={() => setPlanTarget(null)}
        />
      )}

      {/* Exclusão definitiva (lojas de teste) */}
      {deleteTarget && (
        <DeleteSubscriberModal
          row={deleteTarget}
          isDeleting={isDeleting}
          error={deleteError}
          onCancel={() => {
            setDeleteTarget(null);
            setDeleteError(null);
          }}
          onConfirm={() => void handleDelete()}
        />
      )}
    </div>
  );
}

/** Ícone de lixeira usado no botão discreto de exclusão da linha. */
function TrashIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
      />
    </svg>
  );
}

/**
 * Comportamento comum dos modais desta tela: trava o scroll do body e fecha
 * com ESC (exceto durante uma requisição). O callback fica em uma ref para o
 * efeito não ser remontado a cada render do componente pai.
 */
function useModalDismiss(isBusy: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isBusy) onCloseRef.current();
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isBusy]);
}

/** Confirmação do bloqueio manual (status `canceled`). */
function BlockSubscriberModal({
  row,
  isBusy,
  onCancel,
  onConfirm,
}: {
  row: SubscriberRow;
  /** Requisição em andamento (desabilita os botões). */
  isBusy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useModalDismiss(isBusy, onCancel);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:px-4 sm:py-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="block-subscriber-title"
        className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-slate-200 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6"
      >
        <h2
          id="block-subscriber-title"
          className="text-lg font-bold text-slate-900"
        >
          Bloquear assinante?
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">
          O acesso de{" "}
          <strong className="text-slate-800">{row.name || "esta loja"}</strong>{" "}
          será bloqueado imediatamente (status{" "}
          <code className="font-mono text-xs text-slate-700">canceled</code>): o
          painel e o cardápio público saem do ar. Use{" "}
          <strong className="text-slate-800">Desbloquear</strong> para liberar
          de novo.
        </p>

        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={isBusy}
            className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Manter assinatura
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isBusy}
            className="rounded-xl bg-red-500 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-red-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Bloquear acesso
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Modal "Ativar plano" / "Desbloquear".
 *
 * Mostra as três durações do painel (30 dias, 6 meses e 1 ano) já com a data de
 * vencimento resultante — calculada com `extendSubscriptionDate`, a mesma regra
 * usada pela API (soma a partir do vencimento atual quando ele ainda está no
 * futuro; a partir de hoje quando a loja está vencida, em teste ou cancelada).
 *
 * Em loja bloqueada (`canceled`) com período ainda coberto, a primeira opção
 * devolve o acesso até o vencimento atual sem conceder dias novos.
 */
function ActivatePlanModal({
  row,
  pendingDays,
  isUnblocking,
  error,
  onSelectDays,
  onUnblock,
  onClose,
}: {
  row: SubscriberRow;
  /** Duração em andamento (null quando nenhuma opção foi escolhida). */
  pendingDays: number | null;
  /** Requisição de "Desbloquear agora" em andamento. */
  isUnblocking: boolean;
  /** Erro devolvido pela API (exibido dentro do modal). */
  error: string | null;
  onSelectDays: (days: number) => void;
  onUnblock: () => void;
  onClose: () => void;
}) {
  const blocked = isBlockedRow(row);
  const isBusy = pendingDays !== null || isUnblocking;
  const canRestoreNow = blocked && hasCoveredPeriod(row.trial_ends_at);
  const currentDueLabel = formatDate(row.trial_ends_at);

  useModalDismiss(isBusy, onClose);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:px-4 sm:py-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="activate-plan-title"
        className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-slate-200 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="activate-plan-title"
              className="text-lg font-bold text-slate-900"
            >
              {blocked ? "Desbloquear loja" : "Ativar plano"}
            </h2>
            <p className="mt-0.5 truncate text-sm text-slate-600">
              {row.name || "Estabelecimento"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isBusy}
            aria-label="Fechar"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        <p className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600">
          O período é somado ao vencimento atual
          {currentDueLabel ? ` (${currentDueLabel})` : ""} quando ele ainda está
          no futuro; lojas vencidas, em teste ou canceladas contam a partir de
          hoje.
        </p>

        {canRestoreNow && (
          <button
            type="button"
            onClick={onUnblock}
            disabled={isBusy}
            className="mt-3 flex w-full items-center justify-between gap-3 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-3 text-left transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span className="min-w-0">
              <span className="block text-sm font-bold text-emerald-800">
                Desbloquear agora
              </span>
              <span className="block text-xs text-emerald-700">
                Mantém o vencimento atual
                {currentDueLabel ? ` (${currentDueLabel})` : ""}
              </span>
            </span>
            <span className="shrink-0 text-xs font-bold text-emerald-700">
              {isUnblocking ? "Liberando..." : "Desbloquear"}
            </span>
          </button>
        )}

        <p className="mt-4 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {blocked ? "Ou libere por um novo período" : "Escolha o período"}
        </p>

        <ul className="mt-2 space-y-2">
          {MANUAL_PLAN_OPTIONS.map((option) => {
            const nextDue = extendSubscriptionDate(
              row.trial_ends_at,
              option.days
            );
            const nextDueLabel = formatDate(nextDue) ?? "—";
            const isPending = pendingDays === option.days;

            return (
              <li key={option.id}>
                <button
                  type="button"
                  onClick={() => onSelectDays(option.days)}
                  disabled={isBusy}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 px-3.5 py-3 text-left transition hover:border-amber-300 hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-slate-900">
                      {option.label}
                    </span>
                    <span className="block text-xs text-slate-500">
                      {option.shortLabel} · vence em{" "}
                      <span className="font-semibold text-slate-700">
                        {nextDueLabel}
                      </span>
                    </span>
                  </span>
                  <span className="shrink-0 text-xs font-bold text-slate-500">
                    {isPending ? "Ativando..." : "→"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        <p className="mt-4 text-[11px] leading-relaxed text-slate-500">
          O status passa para <code className="font-mono">active</code> e o
          cardápio público volta ao ar automaticamente.
        </p>

        {error && (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-700"
          >
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={onClose}
          disabled={isBusy}
          className="mt-5 w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}

/**
 * Confirmação da exclusão definitiva de uma loja.
 *
 * Pensado para limpar lojas de teste: apaga a conta de acesso e, pelo
 * `on delete cascade`, pedidos, cardápio (produtos/categorias/adicionais),
 * clientes, cupons, fidelidade e integrações do estabelecimento.
 *
 * Proteção obrigatória: só habilita "Excluir definitivamente" depois que o
 * Super Admin digita o nome exato do estabelecimento.
 */
function DeleteSubscriberModal({
  row,
  isDeleting,
  error,
  onCancel,
  onConfirm,
}: {
  row: SubscriberRow;
  isDeleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // Estabelecimentos sem nome (base legada) caem no próprio id.
  const expected = row.name?.trim() || row.id;
  const [typed, setTyped] = useState("");
  const canDelete = typed.trim() === expected && !isDeleting;

  useModalDismiss(isDeleting, onCancel);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:px-4 sm:py-6">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-subscriber-title"
        className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-red-200 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6"
      >
        <h2
          id="delete-subscriber-title"
          className="text-lg font-bold text-slate-900"
        >
          Excluir estabelecimento?
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">
          <strong className="text-slate-800">{row.name || expected}</strong> e
          todos os seus dados serão removidos <strong>permanentemente</strong>.
        </p>

        <ul className="mt-3 space-y-1 rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs leading-relaxed text-red-700">
          <li>• Pedidos, cardápio (produtos, categorias e adicionais)</li>
          <li>• Clientes, cupons e programa de fidelidade</li>
          <li>• Integrações, configurações e a conta de acesso</li>
        </ul>

        <p className="mt-3 text-xs text-slate-500">
          Esta ação não pode ser desfeita. Se a intenção é apenas suspender o
          acesso, use <strong className="text-slate-700">Bloquear</strong>.
        </p>

        <label
          htmlFor="delete-subscriber-confirm"
          className="mt-4 block text-xs font-semibold text-slate-700"
        >
          Digite{" "}
          <span className="font-mono text-slate-900">{expected}</span> para
          confirmar
        </label>
        <input
          id="delete-subscriber-confirm"
          type="text"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          disabled={isDeleting}
          autoComplete="off"
          autoFocus
          placeholder={expected}
          className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 placeholder-slate-400 outline-none transition focus:border-red-400 disabled:cursor-not-allowed disabled:opacity-60"
        />

        {error && (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-700"
          >
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={isDeleting}
            className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!canDelete}
            title={
              canDelete
                ? "Remover a loja e todos os dados definitivamente"
                : `Digite "${expected}" para habilitar`
            }
            className="rounded-xl bg-red-500 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isDeleting ? "Excluindo..." : "Excluir definitivamente"}
          </button>
        </div>
      </div>
    </div>
  );
}

