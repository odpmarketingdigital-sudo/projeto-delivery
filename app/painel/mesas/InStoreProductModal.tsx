"use client";

import { useEffect, useMemo, useState } from "react";
import { DEFAULT_BUSINESS_PROFILE } from "@/lib/businessProfile";
import {
  HALF_HALF_FLAVOR_COUNT,
  buildHalfHalfFlavors,
  halfHalfFlavorsLabel,
  isHalfHalfCompanion,
  resolveHalfHalfBasePrice,
  withHalfHalfLabel,
} from "@/lib/halfHalf";
import {
  buildMenuOptionGroups,
  describeGroupRequirement,
  groupMaxSelect,
  groupMinSelect,
  isSingleChoiceGroup,
} from "@/lib/optionGroups";
import type {
  HalfHalfFlavor,
  MenuAddon,
  MenuAddonGroup,
  MenuProduct,
  ProductOption,
} from "@/lib/types";
import {
  PRODUCT_UNIT_LABELS,
  formatQuantity,
  formatUnitPrice,
  lineTotalOf,
  maxQuantityFor,
  minQuantityFor,
  normalizeProductUnit,
  quantityStep,
  type ProductUnit,
} from "@/lib/units";
import { QuantityStepper } from "@/app/components/QuantityStepper";

/**
 * Configuração de UM item do cardápio no lançamento feito pelo salão.
 *
 * Espelha a experiência da vitrine (`app/components/ProductModal.tsx`), mas com
 * o modelo de dados do painel (`MenuProduct` + `addon_groups`):
 *
 * - grupos de opcionais montados por `lib/optionGroups` (mesmas regras de
 *   obrigatoriedade, mínimo e máximo da loja online);
 * - meio a meio com o produto clicado como 1º sabor e o 2º escolhido entre os
 *   itens da MESMA categoria habilitados (`lib/halfHalf`), preço do sabor mais
 *   caro;
 * - quantidade e observação por item.
 *
 * Os valores exibidos aqui são apenas informativos: o servidor recalcula tudo a
 * partir do banco em `POST /api/tables/orders`.
 */

/** Linha pronta para entrar na comanda (o pai adiciona a chave e controla). */
export interface InStoreOrderLine {
  productId: string;
  /** Nome exibido — no meio a meio já inclui os dois sabores. */
  name: string;
  /** Preço base unitário (meio a meio = sabor mais caro). */
  price: number;
  quantity: number;
  /** Unidade de medida do produto (`un` = inteiro; peso/volume = decimal). */
  unitType: ProductUnit;
  addonIds: string[];
  /** Snapshot dos adicionais (somente exibição; o servidor recobra). */
  addons: ProductOption[];
  /** Ids dos sabores (1º = o próprio produto). Vazio = item inteiro. */
  halfHalfFlavorIds: string[];
  /** Rótulo curto dos sabores ("Meio Calabresa / Meio Frango"). */
  halfHalfLabel: string;
  notes: string;
}

/** Props do configurador de item. */
export interface InStoreProductModalProps {
  /** Produto aberto (já ativo no cardápio). */
  product: MenuProduct;
  /** Produtos ativos da loja — fonte dos 2ºs sabores do meio a meio. */
  products: MenuProduct[];
  /** Grupos de opcionais de todos os produtos (`GET /api/products`). */
  addonGroups: MenuAddonGroup[];
  /** Adicionais de todos os produtos (`GET /api/products`). */
  addons: MenuAddon[];
  /**
   * Habilita o fluxo de meio a meio (`showHalfAndHalf` do ramo da loja — ver
   * `getBusinessProfile(establishment)`). Quando `false`, nenhum produto abre
   * a escolha de 2 sabores, mesmo que a flag esteja marcada no cadastro.
   * Padrão `true` (comportamento anterior, compatível com os chamadores).
   */
  showHalfAndHalf?: boolean;
  /**
   * Texto de ajuda do campo de observação do item — vem de
   * `getBusinessProfile(establishment).observationPlaceholder` (ex.: "Ex: Sem
   * cebola, molho à parte..." em Alimentação × "Ex: Tamanho, cor ou modelo..."
   * em Outros ramos). Padrão = o placeholder do perfil `food_service`.
   */
  observationPlaceholder?: string;
  onConfirm: (line: InStoreOrderLine) => void;
  onClose: () => void;
}

/** Formata valores em R$. */
function currency(value: number): string {
  return Number(value || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

/** Snapshot de sabor a partir de um produto do painel. */
function toFlavor(product: MenuProduct): HalfHalfFlavor {
  return {
    id: product.id,
    name: product.name,
    price: Number(product.price) || 0,
  };
}

export function InStoreProductModal({
  product,
  products,
  addonGroups,
  addons,
  showHalfAndHalf = true,
  observationPlaceholder = DEFAULT_BUSINESS_PROFILE.observationPlaceholder,
  onConfirm,
  onClose,
}: InStoreProductModalProps) {
  const groups = useMemo(
    () => buildMenuOptionGroups(product.id, addonGroups, addons),
    [product.id, addonGroups, addons]
  );

  const [selection, setSelection] = useState<Record<string, string[]>>(() => {
    const initial: Record<string, string[]> = {};
    for (const group of groups) initial[group.id] = [];
    return initial;
  });
  const [notes, setNotes] = useState("");
  // Unidade de medida do produto: `un` mantém quantidade inteira; kg/g/l/ml
  // trabalham com decimais e preço por unidade de medida.
  const unit = normalizeProductUnit(product.unit_type);
  // `null` = o texto digitado no campo de quantidade ainda não é um valor
  // válido (bloqueia o envio e exibe "—" no total do botão).
  const [quantity, setQuantity] = useState<number | null>(() =>
    minQuantityFor(unit)
  );
  // Inteira (padrão) ou meio a meio — só aparece quando a loja habilitou.
  const [halfMode, setHalfMode] = useState<"whole" | "half">("whole");
  const [secondFlavorId, setSecondFlavorId] = useState<string | null>(null);
  const [triedSubmit, setTriedSubmit] = useState(false);

  // Esc fecha apenas este configurador; o lançamento por trás continua aberto.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // Meio a meio só existe quando o ramo da loja permite (`showHalfAndHalf`) e
  // o produto foi cadastrado com a flag ligada.
  const allowHalfHalf = showHalfAndHalf && product.allow_half_half === true;

  // 2ºs sabores possíveis: mesma categoria, habilitados e disponíveis.
  const companions = useMemo(
    () =>
      allowHalfHalf
        ? products.filter(
            (item) =>
              (item.category_id ?? null) === (product.category_id ?? null) &&
              isHalfHalfCompanion(item, product.id)
          )
        : [],
    [allowHalfHalf, product, products]
  );

  const halfHalfMode = allowHalfHalf && halfMode === "half";
  const firstFlavor = useMemo(() => toFlavor(product), [product]);
  const secondFlavor = useMemo(() => {
    if (!halfHalfMode || !secondFlavorId) return null;
    const companion = companions.find((item) => item.id === secondFlavorId);
    return companion ? toFlavor(companion) : null;
  }, [halfHalfMode, secondFlavorId, companions]);
  const halfFlavors = useMemo(
    () =>
      halfHalfMode ? buildHalfHalfFlavors(firstFlavor, secondFlavor) : undefined,
    [halfHalfMode, firstFlavor, secondFlavor]
  );
  const halfHalfBasePrice = halfFlavors
    ? resolveHalfHalfBasePrice(halfFlavors)
    : null;
  const halfHalfInvalid = halfHalfMode && !halfFlavors;
  // Meio a meio com sabor sem preço fechado: a API recusa — bloqueia antes.
  const halfHalfNeedsPrice =
    halfHalfMode && Boolean(halfFlavors) && halfHalfBasePrice === null;

  const optionsById = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const group of groups) {
      for (const option of group.options) map.set(option.id, option);
    }
    return map;
  }, [groups]);

  const selectedOptions = useMemo(() => {
    const list: ProductOption[] = [];
    for (const ids of Object.values(selection)) {
      for (const id of ids) {
        const option = optionsById.get(id);
        if (option) list.push(option);
      }
    }
    return list;
  }, [selection, optionsById]);

  const productPrice = Number(product.price) || 0;
  const basePrice = halfHalfMode ? halfHalfBasePrice ?? 0 : productPrice;
  const addonsPrice = selectedOptions.reduce(
    (sum, option) => sum + (Number(option.price) || 0),
    0
  );
  const unitPrice = basePrice + addonsPrice;
  // Total em tempo real a partir do que está digitado; `null` = inválido.
  const totalPrice = quantity === null ? null : lineTotalOf(unitPrice, quantity);
  const quantityInvalid = quantity === null;

  // Estoque controlado limita a quantidade; sem controle vale o teto da unidade.
  // Em peso/volume o estoque é arredondado para baixo no passo da unidade
  // (estoque 0,55 kg com passo 0,1 → vende até 0,5 kg).
  const unitCap = maxQuantityFor(unit);
  const step = quantityStep(unit);
  const minQuantity = minQuantityFor(unit);
  const stockQuantity =
    product.track_stock === true
      ? unit === "un"
        ? Math.max(0, Math.floor(Number(product.stock_quantity) || 0))
        : Math.max(0, Number(product.stock_quantity) || 0)
      : unitCap;
  const stockCap =
    product.track_stock === true
      ? Math.round(Math.floor(stockQuantity / step + 1e-9) * step * 1000) / 1000
      : unitCap;
  const maxQuantity = Math.max(minQuantity, Math.min(unitCap, stockCap));
  const soldOut = product.track_stock === true && stockCap < minQuantity;

  const invalidGroups = groups.filter(
    (group) => (selection[group.id]?.length ?? 0) < groupMinSelect(group)
  );
  const hasInvalidSelection =
    halfHalfInvalid || halfHalfNeedsPrice || invalidGroups.length > 0;

  const handleConfirm = () => {
    if (soldOut) return;
    if (hasInvalidSelection || quantity === null) {
      setTriedSubmit(true);
      return;
    }
    onConfirm({
      productId: product.id,
      name: halfFlavors
        ? withHalfHalfLabel(product.name, halfFlavors)
        : product.name,
      price: basePrice,
      quantity,
      unitType: unit,
      addonIds: selectedOptions.map((option) => option.id),
      addons: selectedOptions,
      halfHalfFlavorIds: halfFlavors
        ? halfFlavors.map((flavor) => flavor.id)
        : [],
      halfHalfLabel: halfFlavors ? halfHalfFlavorsLabel(halfFlavors) : "",
      notes: notes.trim(),
    });
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-950/50 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        id="in-store-product-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="in-store-product-title"
        className="flex max-h-[92vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:max-h-[88vh] sm:rounded-2xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2
              id="in-store-product-title"
              className="truncate text-sm font-bold text-slate-900"
            >
              {product.name}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {product.category_name ?? "Sem categoria"}
              {productPrice > 0
                ? ` · ${formatUnitPrice(productPrice, unit)}`
                : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar item"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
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

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Preço unitário
            <span className="ml-1 text-slate-900">
              {halfHalfInvalid
                ? "Escolha o 2º sabor"
                : formatUnitPrice(unitPrice, unit)}
            </span>
          </p>
          {allowHalfHalf && (
            <fieldset className="mt-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <legend className="px-1 text-xs font-bold uppercase tracking-wider text-slate-500">
                Como preparar
              </legend>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                    halfHalfMode
                      ? "border-slate-200 bg-white hover:border-slate-400"
                      : "border-amber-400 bg-white ring-1 ring-amber-400"
                  }`}
                >
                  <input
                    type="radio"
                    name="in-store-half-mode"
                    checked={!halfHalfMode}
                    onChange={() => {
                      setHalfMode("whole");
                      setSecondFlavorId(null);
                      setTriedSubmit(false);
                    }}
                    className="mt-0.5 h-3.5 w-3.5 accent-amber-500"
                  />
                  <span>
                    <span className="block font-bold text-slate-900">
                      Inteira
                    </span>
                    <span className="text-slate-500">1 sabor</span>
                  </span>
                </label>
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                    halfHalfMode
                      ? "border-amber-400 bg-white ring-1 ring-amber-400"
                      : "border-slate-200 bg-white hover:border-slate-400"
                  }`}
                >
                  <input
                    type="radio"
                    name="in-store-half-mode"
                    checked={halfHalfMode}
                    onChange={() => setHalfMode("half")}
                    className="mt-0.5 h-3.5 w-3.5 accent-amber-500"
                  />
                  <span>
                    <span className="block font-bold text-slate-900">
                      Meio a meio
                    </span>
                    <span className="text-slate-500">2 sabores</span>
                  </span>
                </label>
              </div>
              <p className="mt-1.5 text-[11px] text-slate-500">
                No meio a meio o preço é o do sabor mais caro.
              </p>
            </fieldset>
          )}
          {halfHalfMode && (
            <fieldset className="mt-3 rounded-xl border border-amber-300/70 bg-amber-50/60 p-3">
              <legend className="px-1 text-xs font-bold uppercase tracking-wider text-amber-700">
                Monte meio a meio{" "}
                <span className="ml-1 rounded-full bg-slate-900 px-1.5 py-0.5 text-[9px] text-white">
                  Obrigatório
                </span>
                <span className="ml-1.5 tabular-nums text-slate-500">
                  {halfFlavors?.length ?? 1}/{HALF_HALF_FLAVOR_COUNT}
                </span>
              </legend>
              <p className="mt-1 text-[11px] font-semibold text-slate-600">
                O 1º sabor é {product.name}. Escolha o 2º sabor da categoria{" "}
                {product.category_name ?? "do item"}.
              </p>

              {/* 1º sabor: fixo no produto aberto. */}
              <div className="mt-2 flex items-center gap-2 rounded-xl border border-amber-400 bg-white px-2.5 py-2 text-xs ring-1 ring-amber-400">
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[9px] font-bold text-white">
                  1
                </span>
                <span className="flex-1 font-medium text-slate-900">
                  {product.name}
                </span>
                <span className="font-bold tabular-nums text-slate-500">
                  {formatUnitPrice(productPrice, unit)}
                </span>
              </div>

              <p className="mb-1 mt-2 text-[10px] font-bold uppercase tracking-wide text-slate-500">
                2º sabor
              </p>

              {companions.length === 0 ? (
                <p className="rounded-lg bg-amber-100 px-2.5 py-1.5 text-[11px] font-semibold text-amber-800">
                  Nenhum outro sabor desta categoria está habilitado para meio a
                  meio. Escolha &ldquo;Inteira&rdquo; ou outro item do cardápio.
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {companions.map((companion) => {
                    const checked = secondFlavorId === companion.id;
                    return (
                      <label
                        key={companion.id}
                        className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                          checked
                            ? "border-amber-400 bg-white ring-1 ring-amber-400"
                            : "border-slate-200 bg-white/70 hover:border-slate-400"
                        }`}
                      >
                        <input
                          type="radio"
                          name="in-store-second-flavor"
                          checked={checked}
                          onChange={() => setSecondFlavorId(companion.id)}
                          className="h-3.5 w-3.5 accent-amber-500"
                        />
                        <span className="flex-1 font-medium text-slate-900">
                          {companion.name}
                        </span>
                        <span className="font-bold tabular-nums text-slate-500">
                          {formatUnitPrice(
                            Number(companion.price) || 0,
                            normalizeProductUnit(companion.unit_type)
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              {halfFlavors && (
                <p className="mt-2 rounded-lg bg-white/80 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700">
                  {halfHalfFlavorsLabel(halfFlavors)}
                  {halfHalfBasePrice === null
                    ? " · sabor sem preço definido"
                    : ` · ${formatUnitPrice(halfHalfBasePrice, unit)}`}
                </p>
              )}
              {halfHalfInvalid && (
                <p
                  role={triedSubmit ? "alert" : undefined}
                  className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold ${
                    triedSubmit
                      ? "bg-red-100 text-red-700"
                      : "text-amber-700"
                  }`}
                >
                  {companions.length === 0
                    ? "Escolha “Inteira” para adicionar este item."
                    : "Escolha o 2º sabor para continuar."}
                </p>
              )}
            </fieldset>
          )}
          {groups.map((group) => {
            const selectedCount = selection[group.id]?.length ?? 0;
            const min = groupMinSelect(group);
            const max = groupMaxSelect(group);
            const single = isSingleChoiceGroup(group);
            const isRequired = group.required || min > 0;
            const groupInvalid = selectedCount < min;
            const highlightInvalid = groupInvalid && triedSubmit;
            const description = group.description?.trim() || "";
            return (
              <fieldset
                key={group.id}
                id={`in-store-group-${group.id}`}
                className={`mt-3 rounded-xl border p-3 transition-colors ${
                  highlightInvalid
                    ? "border-red-400 bg-red-50/70"
                    : "border-slate-200 bg-slate-50/60"
                }`}
              >
                <legend className="px-1 text-xs font-bold text-slate-900">
                  {group.title}{" "}
                  <span
                    className={`ml-1 rounded-full px-1.5 py-0.5 text-[9px] uppercase ${
                      isRequired
                        ? "bg-slate-900 text-white"
                        : "bg-slate-200 text-slate-500"
                    }`}
                  >
                    {isRequired ? "Obrigatório" : "Opcional"}
                  </span>
                  {Number.isFinite(max) && (
                    <span className="ml-1.5 text-[10px] font-semibold tabular-nums text-slate-500">
                      {selectedCount}/{max}
                    </span>
                  )}
                </legend>
                <div className="mt-1 space-y-0.5">
                  <p className="text-[11px] font-semibold text-slate-600">
                    {describeGroupRequirement(min, max)}
                  </p>
                  {description && (
                    <p className="text-[11px] text-slate-500">{description}</p>
                  )}
                </div>
                {groupInvalid && (
                  <p
                    role={highlightInvalid ? "alert" : undefined}
                    className={`mt-1.5 rounded-lg px-2 py-1 text-[11px] font-semibold ${
                      highlightInvalid
                        ? "bg-red-100 text-red-700"
                        : "text-amber-700"
                    }`}
                  >
                    {`Faltam ${min - selectedCount} ${
                      min - selectedCount === 1 ? "seleção" : "seleções"
                    } para completar este grupo.`}
                  </p>
                )}
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {group.options.map((option) => {
                    const checked =
                      selection[group.id]?.includes(option.id) ?? false;
                    const atLimit = !single && !checked && selectedCount >= max;
                    return (
                      <label
                        key={option.id}
                        className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition ${
                          checked
                            ? "border-amber-400 bg-white ring-1 ring-amber-400"
                            : "border-slate-200 bg-white/70"
                        } ${
                          atLimit
                            ? "cursor-not-allowed opacity-50"
                            : "cursor-pointer hover:border-slate-400"
                        }`}
                      >
                        <input
                          type={single ? "radio" : "checkbox"}
                          name={`in-store-${group.id}`}
                          checked={checked}
                          disabled={atLimit}
                          onChange={() =>
                            setSelection((previous) => {
                              const current = previous[group.id] ?? [];
                              if (single) {
                                return { ...previous, [group.id]: [option.id] };
                              }
                              if (current.includes(option.id)) {
                                return {
                                  ...previous,
                                  [group.id]: current.filter(
                                    (id) => id !== option.id
                                  ),
                                };
                              }
                              if (current.length >= max) return previous;
                              return {
                                ...previous,
                                [group.id]: [...current, option.id],
                              };
                            })
                          }
                          className="h-3.5 w-3.5 accent-amber-500 disabled:cursor-not-allowed"
                        />
                        <span className="flex-1 font-medium text-slate-900">
                          {option.name}
                        </span>
                        <span className="font-bold tabular-nums text-slate-500">
                          {option.price > 0
                            ? `+ ${currency(option.price)}`
                            : "Incluso"}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}

          <div className="mt-3">
            <label
              htmlFor="in-store-item-notes"
              className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-500"
            >
              Observação do item
            </label>
            <textarea
              id="in-store-item-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={2}
              maxLength={300}
              placeholder={observationPlaceholder}
              className="w-full resize-none rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-amber-400 focus:outline-none focus:ring-1 focus:ring-amber-400"
            />
          </div>
        </div>

      <footer className="shrink-0 border-t border-slate-200 bg-white px-4 py-3">
        {hasInvalidSelection && (
          <p
            role={triedSubmit ? "alert" : "status"}
            className={`mb-2 rounded-lg px-2 py-1 text-[11px] font-semibold ${
              triedSubmit ? "bg-red-50 text-red-600" : "bg-amber-50 text-amber-700"
            }`}
          >
            {triedSubmit
              ? `Complete a seleção: ${[
                  ...(halfHalfInvalid ? ["o 2º sabor do meio a meio"] : []),
                  ...invalidGroups.map((group) => group.title),
                ].join(", ")}.`
              : halfHalfInvalid
                ? "Escolha o 2º sabor do meio a meio para lançar o item."
                : halfHalfNeedsPrice
                  ? "Um dos sabores está sem preço definido — ajuste no cardápio."
                  : "Selecione as opções obrigatórias para lançar o item."}
          </p>
        )}
        {quantityInvalid && (
          <p
            role={triedSubmit ? "alert" : "status"}
            className={`mb-2 rounded-lg px-2 py-1 text-[11px] font-semibold ${
              triedSubmit ? "bg-red-50 text-red-600" : "bg-amber-50 text-amber-700"
            }`}
          >
            {`Quantidade inválida. Informe um valor entre ${formatQuantity(
              minQuantity,
              unit
            )} e ${formatQuantity(maxQuantity, unit)}${
              unit === "un" ? "" : ` ${PRODUCT_UNIT_LABELS[unit]}`
            }.`}
          </p>
        )}
        <div className="flex items-end gap-3">
          <div className="flex shrink-0 flex-col gap-1.5">
            <label
              htmlFor="in-store-item-quantity"
              className="block text-[10px] font-bold uppercase tracking-wider text-slate-500"
            >
              Qtd.{unit === "un" ? "" : ` (${PRODUCT_UNIT_LABELS[unit]})`}
            </label>
            <QuantityStepper
              id="in-store-item-quantity"
              unit={unit}
              value={quantity}
              onChange={setQuantity}
              min={minQuantity}
              max={maxQuantity}
              itemLabel={product.name}
              showUnit={false}
              size="xl"
              disabled={soldOut}
            />
          </div>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={soldOut}
            className="h-11 flex-1 whitespace-nowrap rounded-xl bg-amber-500 px-3 text-xs font-bold tabular-nums text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500"
          >
            {soldOut
              ? "Esgotado"
              : halfHalfInvalid
                ? "Escolha o 2º sabor"
                : quantityInvalid
                  ? "Adicionar à comanda · —"
                  : `Adicionar à comanda · ${currency(totalPrice ?? 0)}`}
          </button>
        </div>
      </footer>
      </div>
    </div>
  );
}
