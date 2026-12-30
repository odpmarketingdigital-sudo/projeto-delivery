"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_BUSINESS_PROFILE } from "@/lib/businessProfile";
import type {
  MenuAddon,
  MenuAddonGroup,
  MenuProduct,
  RestaurantTable,
} from "@/lib/types";
import {
  InStoreProductModal,
  type InStoreOrderLine,
} from "./InStoreProductModal";
import {
  formatUnitPrice,
  lineTotalOf,
  maxQuantityFor,
  normalizeProductUnit,
} from "@/lib/units";
import {
  filterProductsBySearch,
  normalizeProductSearchText,
} from "@/lib/productSearch";
import { QuantityStepper } from "@/app/components/QuantityStepper";

/**
 * Lançamento de pedido NO SALÃO (mesa ou balcão).
 *
 * Modal compartilhado por `/painel/mesas` e pelo atalho de balcão: monta a
 * comanda a partir do cardápio real (`GET /api/products`), com quantidade,
 * adicionais e observação por item, e envia para `POST /api/tables/orders`.
 *
 * Ao tocar em um produto abre o configurador de item
 * (`InStoreProductModal`), que oferece exatamente as mesmas opções da vitrine:
 * grupos de opcionais com suas regras (`lib/optionGroups`) e meio a meio
 * (`lib/halfHalf`). O total exibido aqui é apenas informativo: o servidor
 * recalcula preços de produtos, adicionais e sabores a partir do banco.
 */

/** Linha da comanda em edição (configuração do item + chave local). */
interface ComandaLine extends InStoreOrderLine {
  /** Chave local: o mesmo produto com configurações diferentes é outra linha. */
  key: string;
}

/** Chave única para uma nova linha da comanda. */
function createLineKey(productId: string): string {
  return `${productId}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 7)}`;
}

/** Props do modal. */
export interface InStoreOrderModalProps {
  /** Loja dona do cardápio e do pedido. */
  establishmentId: string;
  /** Canal do lançamento. */
  channel: "table" | "counter";
  /** Mesa selecionada (obrigatória em `channel = "table"`). */
  table: RestaurantTable | null;
  /**
   * Habilita o meio a meio no configurador de item (`showHalfAndHalf` do ramo
   * da loja). Padrão `true` — o salão só é liberado em Alimentação.
   */
  showHalfAndHalf?: boolean;
  /**
   * Texto de ajuda do campo de observação do item (`observationPlaceholder`
   * do perfil do ramo — ver `getBusinessProfile`). Repassado ao
   * <InStoreProductModal>; omitido cai no placeholder padrão do perfil.
   */
  observationPlaceholder?: string;
  onClose: () => void;
  /** Chamado após o pedido ser criado (mensagem já formatada). */
  onCreated: (message: string) => void;
}

/** Formata valores em R$. */
function currency(value: number): string {
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export function InStoreOrderModal({
  establishmentId,
  channel,
  table,
  showHalfAndHalf = true,
  observationPlaceholder = DEFAULT_BUSINESS_PROFILE.observationPlaceholder,
  onClose,
  onCreated,
}: InStoreOrderModalProps) {
  const [menu, setMenu] = useState<{
    products: MenuProduct[];
    addons: MenuAddon[];
    addonGroups: MenuAddonGroup[];
  } | null>(null);
  const [isLoadingMenu, setIsLoadingMenu] = useState(true);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [lines, setLines] = useState<ComandaLine[]>([]);
  const [customerName, setCustomerName] = useState("");
  const [notes, setNotes] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Produto aberto no configurador de item (null = nenhum).
  const [configuring, setConfiguring] = useState<MenuProduct | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      setIsLoadingMenu(true);
      setMenuError(null);
      try {
        const params = new URLSearchParams({
          establishment_id: establishmentId,
        });
        const res = await fetch(`/api/products?${params.toString()}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao carregar o cardápio.");
        }
        if (!active) return;
        setMenu({
          products: Array.isArray(data.products)
            ? (data.products as MenuProduct[])
            : [],
          addons: Array.isArray(data.addons)
            ? (data.addons as MenuAddon[])
            : [],
          addonGroups: Array.isArray(data.addon_groups)
            ? (data.addon_groups as MenuAddonGroup[])
            : [],
        });
      } catch (err) {
        if (!active) return;
        setMenuError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        if (active) setIsLoadingMenu(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [establishmentId]);

  // Fecha com Esc (o modal cobre a tela inteira e trava a rolagem do fundo).
  // Com o configurador de item aberto, o Esc pertence a ele.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.getElementById("in-store-product-dialog")) return;
      onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  /** Produtos ativos (fonte do cardápio e dos 2ºs sabores do meio a meio). */
  const activeProducts = useMemo(
    () => (menu?.products ?? []).filter((product) => product.is_active),
    [menu]
  );

  const products = useMemo(() => {
    const term = normalizeProductSearchText(search);
    if (!term) return activeProducts;
    // Busca por nome, SKU e código de barras (itens com código exato vêm
    // primeiro) — o mesmo helper do PDV (`lib/productSearch.ts`).
    const matches = filterProductsBySearch(activeProducts, search);
    const seen = new Set(matches.map((product) => product.id));
    // Mantém a busca pela categoria, como antes.
    for (const product of activeProducts) {
      if (seen.has(product.id)) continue;
      if (normalizeProductSearchText(product.category_name).includes(term)) {
        seen.add(product.id);
        matches.push(product);
      }
    }
    return matches;
  }, [activeProducts, search]);

  /** Total informativo (o servidor recalcula com os preços do banco). */
  const total = useMemo(
    () =>
      lines.reduce((sum, line) => {
        const addonsPrice = line.addons.reduce(
          (acc, addon) => acc + (Number(addon.price) || 0),
          0
        );
        return sum + lineTotalOf(line.price + addonsPrice, line.quantity);
      }, 0),
    [lines]
  );

  /**
   * Inclui a configuração vinda do configurador de item. Repetições idênticas
   * (mesmo produto, adicionais, sabores e sem observação) só somam quantidade.
   */
  const addLine = useCallback((line: InStoreOrderLine) => {
    const signature = (entry: InStoreOrderLine) =>
      [
        [...entry.addonIds].sort().join(","),
        entry.halfHalfFlavorIds.join(","),
      ].join("|");
    setLines((current) => {
      const index = current.findIndex(
        (entry) =>
          entry.productId === line.productId &&
          entry.notes.trim().length === 0 &&
          line.notes.trim().length === 0 &&
          signature(entry) === signature(line)
      );
      if (index >= 0) {
        const next = [...current];
        // Teto por unidade (`un` = 99; g/ml = 9999) e arredondamento na
        // precisão da coluna (`numeric(12,3)`).
        const unit = normalizeProductUnit(next[index].unitType);
        const merged =
          Math.round((next[index].quantity + line.quantity) * 1000) / 1000;
        next[index] = {
          ...next[index],
          quantity: Math.min(maxQuantityFor(unit), merged),
        };
        return next;
      }
      return [...current, { ...line, key: createLineKey(line.productId) }];
    });
  }, []);

  /**
   * Atualiza a quantidade da linha com o valor do campo editável (os botões
   * `−`/`+` do seletor também passam por aqui). Texto ainda inválido (`null`)
   * mantém o último valor válido; ao sair do campo o seletor normaliza,
   * arredonda e reenvia o número.
   */
  const setLineQuantity = useCallback((key: string, quantity: number | null) => {
    if (quantity === null) return;
    setLines((current) =>
      current.map((line) => {
        if (line.key !== key) return line;
        const unit = normalizeProductUnit(line.unitType);
        return { ...line, quantity: Math.min(maxQuantityFor(unit), quantity) };
      })
    );
  }, []);

  /** Remove a linha inteira (independente da unidade de medida). */
  const removeLine = useCallback((key: string) => {
    setLines((current) => current.filter((line) => line.key !== key));
  }, []);

  const setLineNotes = useCallback((key: string, value: string) => {
    setLines((current) =>
      current.map((line) =>
        line.key === key ? { ...line, notes: value } : line
      )
    );
  }, []);

  const submit = useCallback(async () => {
    if (lines.length === 0) {
      setSubmitError("Adicione pelo menos um item à comanda.");
      return;
    }
    if (channel === "table" && !table) {
      setSubmitError("Escolha a mesa antes de lançar o pedido.");
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch("/api/tables/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: establishmentId,
          channel,
          table_id: channel === "table" ? table?.id : undefined,
          customer_name: customerName,
          // A forma de pagamento NÃO é escolhida no lançamento: ela é definida
          // na hora de fechar a conta (comanda da mesa). O servidor grava o
          // padrão (`dinheiro`) e o painel ajusta no fechamento.
          notes,
          items: lines.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            addonIds: line.addonIds,
            // Vazio/ausente = item inteiro (1 sabor).
            ...(line.halfHalfFlavorIds.length > 0
              ? { halfHalfFlavorIds: line.halfHalfFlavorIds }
              : {}),
            notes: line.notes,
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Falha ao lançar o pedido.");

      const where = channel === "table" ? (table?.label ?? "mesa") : "balcão";
      onCreated(`Pedido lançado no ${where}.`);
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSubmitting(false);
    }
  }, [
    lines,
    channel,
    table,
    establishmentId,
    customerName,
    notes,
    onCreated,
    onClose,
  ]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        id="in-store-order-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="in-store-order-title"
        className="flex h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:h-[85vh] sm:rounded-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2
              id="in-store-order-title"
              className="flex items-center gap-2 text-sm font-bold text-slate-900 sm:text-base"
            >
              <span aria-hidden="true">{channel === "table" ? "🍽️" : "🧾"}</span>
              <span className="truncate">
                {channel === "table"
                  ? `Lançar pedido · ${table?.label ?? "Mesa"}`
                  : "Lançar pedido · Balcão"}
              </span>
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              O pedido entra no Kanban como pendente e o salão é atualizado em
              tempo real.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar lançamento"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-2">
          {/* Cardápio -------------------------------------------------------- */}
          <section className="flex min-h-0 flex-col border-b border-slate-200 lg:border-b-0 lg:border-r">
            <div className="shrink-0 px-4 pt-3 sm:px-5">
              <label htmlFor="in-store-search" className="sr-only">
                Buscar produto no cardápio
              </label>
              <input
                id="in-store-search"
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar por nome, SKU ou código…"
                className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-amber-500"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5">
              {isLoadingMenu && (
                <p className="text-sm text-slate-600">Carregando cardápio…</p>
              )}
              {menuError && (
                <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  {menuError}
                </p>
              )}
              {!isLoadingMenu && !menuError && products.length === 0 && (
                <p className="text-sm text-slate-600">
                  Nenhum produto ativo no cardápio. Cadastre os itens em
                  “Cardápio” para lançar pedidos no salão.
                </p>
              )}
              <ul className="space-y-1.5">
                {products.map((product) => (
                  <li key={product.id}>
                    <button
                      type="button"
                      onClick={() => setConfiguring(product)}
                      className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 px-3 py-2 text-left transition hover:border-amber-300 hover:bg-amber-50/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold text-slate-900">
                          {product.name}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                          {product.category_name ?? "Sem categoria"}
                        </span>
                      </span>
                      <span className="shrink-0 text-sm font-bold tabular-nums text-slate-700">
                        {formatUnitPrice(
                          Number(product.price) || 0,
                          normalizeProductUnit(product.unit_type)
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          {/* Comanda --------------------------------------------------------- */}
          <section className="flex min-h-0 flex-col">
            <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 sm:px-5">
              <h3 className="text-sm font-bold text-slate-900">
                Comanda {lines.length > 0 && `(${lines.length})`}
              </h3>
              {lines.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLines([])}
                  className="text-xs font-semibold text-slate-500 transition hover:text-red-600"
                >
                  Limpar
                </button>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5">
              {lines.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-300 px-3 py-6 text-center text-sm text-slate-500">
                  Toque nos produtos ao lado para montar a comanda.
                </p>
              ) : (
                <ul className="space-y-2">
                  {lines.map((line) => {
                    const addonsPrice = line.addons.reduce(
                      (acc, addon) => acc + (Number(addon.price) || 0),
                      0
                    );
                    const lineUnit = normalizeProductUnit(line.unitType);
                    const lineTotal = lineTotalOf(
                      line.price + addonsPrice,
                      line.quantity
                    );
                    return (
                      <li
                        key={line.key}
                        className="rounded-xl border border-slate-200 px-3 py-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-slate-900">
                              {line.name}
                            </p>
                            <p className="text-[11px] tabular-nums text-slate-500">
                              {formatUnitPrice(line.price, lineUnit)} cada
                            </p>
                            {line.halfHalfLabel && (
                              <p className="mt-1 inline-flex rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                                {line.halfHalfLabel}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 text-sm font-bold tabular-nums text-slate-900">
                            {currency(lineTotal)}
                          </span>
                        </div>

                        {line.addons.length > 0 && (
                          <ul className="mt-1.5 flex flex-wrap gap-1">
                            {line.addons.map((addon) => (
                              <li
                                key={addon.id}
                                className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600"
                              >
                                {addon.name}
                                {Number(addon.price) > 0 &&
                                  ` · +${currency(Number(addon.price))}`}
                              </li>
                            ))}
                          </ul>
                        )}

                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {/* Edição direta: o campo aceita o valor digitado e
                              normaliza ao sair; `−` no piso remove a linha. */}
                          <QuantityStepper
                            unit={lineUnit}
                            value={line.quantity}
                            onChange={(next) => setLineQuantity(line.key, next)}
                            max={maxQuantityFor(lineUnit)}
                            itemLabel={line.name}
                            size="sm"
                            onRemoveAtMin={() => removeLine(line.key)}
                          />

                          <input
                            type="text"
                            value={line.notes}
                            onChange={(event) =>
                              setLineNotes(line.key, event.target.value)
                            }
                            placeholder="Observação do item"
                            aria-label={`Observação de ${line.name}`}
                            className="h-7 min-w-0 flex-1 rounded-lg border border-slate-300 px-2 text-[11px] text-slate-900 outline-none placeholder:text-slate-400 focus:border-amber-500"
                          />

                          <button
                            type="button"
                            onClick={() => removeLine(line.key)}
                            aria-label={`Remover ${line.name} da comanda`}
                            className="rounded-lg p-1 text-slate-400 transition hover:bg-red-50 hover:text-red-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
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
                              <path d="M4 7h16M9 7V5h6v2m-8 0 1 12h8l1-12M10 11v4m4-4v4" />
                            </svg>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}


              <div className="mt-3 space-y-2">
                <div>
                  <label
                    htmlFor="in-store-customer"
                    className="text-[11px] font-semibold uppercase tracking-wider text-slate-500"
                  >
                    Cliente na comanda (opcional)
                  </label>
                  <input
                    id="in-store-customer"
                    type="text"
                    value={customerName}
                    onChange={(event) => setCustomerName(event.target.value)}
                    placeholder={
                      channel === "table" ? "Nome do cliente" : "Nome no balcão"
                    }
                    className="mt-1 h-9 w-full rounded-lg border border-slate-300 px-3 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-amber-500"
                  />
                </div>
                <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-500">
                  A forma de pagamento não é escolhida aqui: ela é definida em
                  “Pedir conta” → comanda, no fechamento da mesa/balcão.
                </p>
                <div>
                  <label
                    htmlFor="in-store-notes"
                    className="text-[11px] font-semibold uppercase tracking-wider text-slate-500"
                  >
                    Observação geral
                  </label>
                  <textarea
                    id="in-store-notes"
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    rows={2}
                    placeholder="Ex.: sem cebola, trazer a conta junto"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-amber-500"
                  />
                </div>
              </div>
            </div>

            <div className="shrink-0 border-t border-slate-200 px-4 py-3 sm:px-5">
              {submitError && (
                <p className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {submitError}
                </p>
              )}
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Total da comanda
                  </p>
                  <p className="text-lg font-bold tabular-nums text-slate-900">
                    {currency(total)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={isSubmitting || lines.length === 0}
                  className="inline-flex h-10 items-center rounded-xl bg-amber-400 px-4 text-sm font-bold text-slate-950 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSubmitting ? "Lançando…" : "Lançar pedido"}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>

      {configuring && (
        <InStoreProductModal
          product={configuring}
          products={activeProducts}
          addonGroups={menu?.addonGroups ?? []}
          addons={menu?.addons ?? []}
          showHalfAndHalf={showHalfAndHalf}
          observationPlaceholder={observationPlaceholder}
          onClose={() => setConfiguring(null)}
          onConfirm={(line) => {
            addLine(line);
            setConfiguring(null);
          }}
        />
      )}
    </div>
  );
}

