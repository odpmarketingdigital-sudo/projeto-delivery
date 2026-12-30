"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import {
  InStoreProductModal,
  type InStoreOrderLine,
} from "@/app/painel/mesas/InStoreProductModal";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import { getBusinessProfile } from "@/lib/businessProfile";
import { halfHalfFlavorsLabel } from "@/lib/halfHalf";
import { buildMenuOptionGroups } from "@/lib/optionGroups";
import {
  filterProductsBySearch,
  findExactProductByCode,
} from "@/lib/productSearch";
import { requestOrderPrint } from "@/lib/printClient";
import {
  IN_STORE_PAYMENT_OPTIONS,
  inStoreCardType,
  normalizeInStorePaymentMethod,
  paymentMethodLabel,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  PDV_CARD_BRAND_NONE,
  PDV_CARD_BRAND_OPTIONS,
  PDV_CARD_BRAND_OTHER,
  PDV_CASH_QUICK_AMOUNTS,
  PDV_SERVICE_CHANNEL_OPTIONS,
  computePdvDiscount,
  emptyPdvAddress,
  formatPdvAddress,
  formatPdvCurrency,
  formatPdvMoneyInput,
  isPdvAddressComplete,
  parsePdvMoneyInput,
  pdvChannelRequiresAddress,
  planPdvPartialPayment,
  planPdvPayments,
  resolvePdvCardBrand,
  roundCurrency,
  type PdvAddressInput,
  type PdvDiscountType,
  type PdvServiceChannel,
} from "@/lib/pdv";
import type {
  CashRegisterState,
  MenuAddon,
  MenuAddonGroup,
  MenuProduct,
  PanelOrderItem,
  PdvCheckoutResult,
  PdvPartialPaymentResult,
  PdvPartialSale,
  PdvPartialSalesResponse,
  RestaurantTable,
} from "@/lib/types";
import {
  PRODUCT_UNIT_LABELS,
  formatQuantity,
  formatUnitPrice,
  lineTotalOf,
  maxQuantityFor,
  normalizeProductUnit,
} from "@/lib/units";
import { QuantityStepper } from "@/app/components/QuantityStepper";
import { PdvCashHistory } from "./PdvCashHistory";
import { PdvCashPanel, type PdvCashAction } from "./PdvCashPanel";
import { PdvOpenTablesModal } from "./PdvOpenTables";
import {
  PdvPartialPaymentPanel,
  type PdvPartialPaymentSnapshot,
} from "./PdvPartialPaymentPanel";
import {
  PdvReceiptPortal,
  type PdvReceiptData,
  type PdvReceiptLine,
} from "./PdvReceipt";

/**
 * PDV de balcão (`/painel/pdv`) — a venda presencial SEM entrega.
 *
 * É a terceira ponta do salão, ao lado de `/painel/mesas` e da comanda do
 * garçom: aqui o operador monta a venda no cardápio real (`GET /api/products`),
 * aplica desconto, divide o pagamento, recebe o dinheiro (com troco) e imprime
 * o cupom **não fiscal** na térmica.
 *
 * Quem manda nos números é o servidor:
 *  - `POST /api/pdv/checkout` (modo **Pagar tudo**) remonta os itens pelo banco
 *    (`lib/inStoreOrderItems`), recalcula desconto e pagamentos (`lib/pdv`) e
 *    devolve `PdvCheckoutResult` — o total exibido aqui é só pré-visualização
 *    (as mesmas funções puras de `lib/pdv`, então bate);
 *  - `POST /api/pdv/payments` (modo **Pagamento parcial / dividir**) registra
 *    UMA parcela por vez (cria o pedido na primeira com as mesmas regras do
 *    checkout e grava `payment_status = "parcial"`); cada parcela entra no caixa
 *    com a sua forma de pagamento e o pedido só vira `pago` quando o saldo zera.
 *    `GET /api/pdv/payments` lista as vendas parcialmente pagas para retomar;
 *  - `POST /api/cash-register` abre/fecha o turno e lança sangria/suprimento;
 *    sem caixa aberto a venda continua (a resposta traz `cash_warning`).
 *
 * O atalho “Mesas em aberto” reaproveita o fechamento de conta de
 * `/painel/mesas` (`PUT /api/tables { action: "close" }`), que também lança a
 * venda na gaveta do turno aberto.
 */

/** Linha do carrinho (configuração do item + chave local). */
interface PdvCartLine extends InStoreOrderLine {
  key: string;
}

/** Linha do bloco de pagamento. */
interface PdvPaymentRow {
  key: string;
  method: InStorePaymentMethod;
  /** Texto digitado (aceita "50,00"); vazio = ainda não informado. */
  amountInput: string;
  /**
   * Bandeira escolhida no seletor do cartão (`PDV_CARD_BRAND_OPTIONS`), vazio
   * (`PDV_CARD_BRAND_NONE`) = não informar e `PDV_CARD_BRAND_OTHER` = "Outra…"
   * (libera `cardBrandCustom`). Ignorado nas formas que não são cartão.
   */
  cardBrandOption: string;
  /** Bandeira digitada em "Outra…" (normalizada por `resolvePdvCardBrand`). */
  cardBrandCustom: string;
}

/** Campo de texto padrão do checkout (foco emerald consistente). */
const PDV_FIELD_CLASS =
  "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20";

/** Campo compacto (número, UF, CEP, complemento). */
const PDV_FIELD_SMALL_CLASS =
  "rounded-lg border border-slate-300 bg-white px-2 py-2 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20";

/** Select padrão do checkout. */
const PDV_SELECT_CLASS =
  "rounded-lg border border-slate-300 bg-white px-2 py-2 text-sm text-slate-700 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20";

/** Chave única de uma linha do carrinho. */
function createLineKey(productId: string): string {
  return `${productId}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 7)}`;
}

/** Chave única de uma linha de pagamento. */
function createPaymentKey(): string {
  return `pay-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 7)}`;
}

/** Preço unitário do item já com os adicionais escolhidos. */
function lineUnitPrice(line: InStoreOrderLine): number {
  const addonsTotal = line.addons.reduce(
    (sum, addon) => sum + (Number(addon.price) || 0),
    0
  );
  return roundCurrency((Number(line.price) || 0) + addonsTotal);
}

/** Cria a linha de pagamento inicial (dinheiro, valor em branco). */
function initialPaymentRows(): PdvPaymentRow[] {
  return [
    {
      key: createPaymentKey(),
      method: "dinheiro",
      amountInput: "",
      cardBrandOption: PDV_CARD_BRAND_NONE,
      cardBrandCustom: "",
    },
  ];
}

/** Bandeira efetiva da linha (só faz sentido quando a forma é de cartão). */
function rowCardBrand(row: PdvPaymentRow): string | null {
  if (!inStoreCardType(row.method)) return null;
  return resolvePdvCardBrand(row.cardBrandOption, row.cardBrandCustom);
}

/** Modo de recebimento do PDV: tudo de uma vez ou em parcelas. */
type PdvPaymentMode = "full" | "partial";

/** Opções do seletor "Pagar tudo" x "Pagamento parcial / dividir". */
const PDV_PAYMENT_MODE_OPTIONS: ReadonlyArray<{
  value: PdvPaymentMode;
  label: string;
  hint: string;
}> = [
  {
    value: "full",
    label: "Pagar tudo",
    hint: "Receba a venda inteira de uma vez (uma ou várias formas no mesmo recebimento).",
  },
  {
    value: "partial",
    label: "Pagamento parcial / dividir",
    hint: "Receba uma parte agora (ex.: R$ 30 em dinheiro + R$ 70 no crédito depois). Cada parcela entra no caixa com a sua forma.",
  },
];

/**
 * Venda em pagamento parcial na tela (criada na primeira parcela e mantida até
 * o saldo zerar). Quando vem do carrinho, `lines` é o snapshot do cupom; quando
 * é retomada da lista de abertos (`GET /api/pdv/payments`), os itens vêm do
 * próprio pedido gravado no banco.
 */
interface PdvPartialSaleSnapshot {
  orderId: string;
  orderNumber: string;
  senha: string | null;
  createdAt: string;
  serviceChannel: string;
  tableLabel: string | null;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  notes: string | null;
  lines: PdvReceiptLine[];
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  paidTotal: number;
  remainingTotal: number;
  payments: PdvPartialPaymentSnapshot[];
}

/** Linhas do cupom a partir do carrinho (snapshot na hora do recebimento). */
function receiptLinesFromCart(lines: PdvCartLine[]): PdvReceiptLine[] {
  return lines.map((line) => ({
    name: line.name,
    quantity: line.quantity,
    unitType: normalizeProductUnit(line.unitType),
    unitPrice: lineUnitPrice(line),
    addons: line.addons.map((addon) => ({
      name: addon.name,
      price: Number(addon.price) || 0,
    })),
    halfHalfLabel:
      line.halfHalfFlavorIds.length === 2 ? line.halfHalfLabel : null,
    notes: line.notes.trim() ? line.notes.trim() : null,
  }));
}

/** Linhas do cupom a partir dos itens gravados no pedido (venda retomada). */
function receiptLinesFromOrderItems(items: PanelOrderItem[]): PdvReceiptLine[] {
  return items.map((item) => {
    const flavors = item.half_half?.flavors ?? [];
    return {
      name: item.name,
      quantity: Number(item.quantity) || 0,
      unitType: normalizeProductUnit(item.unit_type),
      unitPrice: Number(item.unit_price) || 0,
      addons: (item.addons ?? []).map((addon) => ({
        name: addon.name,
        price: Number(addon.price) || 0,
      })),
      halfHalfLabel:
        flavors.length === 2 ? halfHalfFlavorsLabel(flavors) : null,
      notes: item.notes?.trim() ? item.notes.trim() : null,
    };
  });
}

/** Itens do pedido recriados como linhas do carrinho (exibição travada). */
function cartLinesFromOrderItems(items: PanelOrderItem[]): PdvCartLine[] {
  return items.map((item, index) => {
    const addons = (item.addons ?? []).map((addon) => ({
      id: addon.id,
      name: addon.name,
      price: Number(addon.price) || 0,
    }));
    const addonsTotal = addons.reduce((sum, addon) => sum + addon.price, 0);
    const unitPrice = Number(item.unit_price) || 0;
    const flavors = item.half_half?.flavors ?? [];
    return {
      key: `parcial-${index}-${item.product_id ?? "item"}`,
      productId: item.product_id ?? "",
      name: item.name,
      price: roundCurrency(Math.max(0, unitPrice - addonsTotal)),
      quantity: Number(item.quantity) || 0,
      unitType: normalizeProductUnit(item.unit_type),
      addonIds: addons.map((addon) => addon.id),
      addons,
      halfHalfFlavorIds: flavors.map((flavor) => flavor.id),
      halfHalfLabel: flavors.length === 2 ? halfHalfFlavorsLabel(flavors) : "",
      notes: item.notes ?? "",
    };
  });
}

/** Parcelas da resposta da API no formato da tela. */
function partialPaymentsFromApi(
  payments: PdvPartialPaymentResult["payments"]
): PdvPartialPaymentSnapshot[] {
  return payments.map((payment) => ({
    method: normalizeInStorePaymentMethod(payment.method),
    amount: roundCurrency(Number(payment.amount) || 0),
    cardType: payment.card_type,
    cardBrand: payment.card_brand,
    cashReceived:
      payment.cash_received === null || payment.cash_received === undefined
        ? null
        : roundCurrency(Number(payment.cash_received) || 0),
    changeAmount:
      payment.change_amount === null || payment.change_amount === undefined
        ? null
        : roundCurrency(Number(payment.change_amount) || 0),
    createdAt: payment.created_at,
  }));
}

export function PainelPdv() {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading: isLoadingEst,
    error: estError,
    select,
  } = useEstablishment();

  // ---- Cardápio -----------------------------------------------------------
  const [menu, setMenu] = useState<{
    products: MenuProduct[];
    addons: MenuAddon[];
    addonGroups: MenuAddonGroup[];
  } | null>(null);
  const [isLoadingMenu, setIsLoadingMenu] = useState(true);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  /** Produto aberto no configurador de item (null = nenhum). */
  const [configuring, setConfiguring] = useState<MenuProduct | null>(null);

  // ---- Venda em edição ----------------------------------------------------
  const [lines, setLines] = useState<PdvCartLine[]>([]);
  const [discountType, setDiscountType] = useState<PdvDiscountType>("value");
  const [discountInput, setDiscountInput] = useState("");
  const [payments, setPayments] = useState<PdvPaymentRow[]>(initialPaymentRows);
  /**
   * Modo de recebimento: `full` = "Pagar tudo" (fluxo rápido de sempre) e
   * `partial` = "Pagamento parcial / dividir" (uma parcela por vez até zerar).
   */
  const [paymentMode, setPaymentMode] = useState<PdvPaymentMode>("full");
  /** Venda em pagamento parcial em andamento (`null` = nenhuma). */
  const [partialSale, setPartialSale] = useState<PdvPartialSaleSnapshot | null>(
    null
  );
  /**
   * Valor a receber AGORA no modo parcial (texto do campo, ex.: "30,00").
   * `null` = ainda não digitado: o campo mostra o restante (`partialAmountValue`).
   */
  const [partialAmountInput, setPartialAmountInput] = useState<string | null>(
    null
  );
  /** Forma de pagamento da parcela atual. */
  const [partialMethod, setPartialMethod] =
    useState<InStorePaymentMethod>("dinheiro");
  /** Bandeira do cartão da parcela (mesmo seletor do "Pagar tudo"). */
  const [partialCardBrandOption, setPartialCardBrandOption] =
    useState(PDV_CARD_BRAND_NONE);
  const [partialCardBrandCustom, setPartialCardBrandCustom] = useState("");
  /** Dinheiro entregue na parcela em dinheiro (para calcular o troco). */
  const [partialCashInput, setPartialCashInput] = useState("");
  /** Vendas com pagamento parcial em aberto da loja (retomar recebimento). */
  const [openPartials, setOpenPartials] = useState<PdvPartialSale[]>([]);
  const [isLoadingPartials, setIsLoadingPartials] = useState(false);
  const [partialsError, setPartialsError] = useState<string | null>(null);
  const [partialsMigrationRequired, setPartialsMigrationRequired] =
    useState(false);
  const [customerName, setCustomerName] = useState("");
  const [notes, setNotes] = useState("");
  /** `false` = item pronto na hora (não vai para a cozinha). */
  const [sendToKitchen, setSendToKitchen] = useState(true);

  // ---- Canal de atendimento / cliente -------------------------------------
  /** Canal escolhido (`orders.service_channel`): balcão, retirada, delivery, mesa. */
  const [channel, setChannel] = useState<PdvServiceChannel>("counter");
  /** Telefone do cliente (obrigatório no Delivery). */
  const [customerPhone, setCustomerPhone] = useState("");
  /** Endereço de entrega (obrigatório no Delivery: rua, número e bairro). */
  const [address, setAddress] = useState<PdvAddressInput>(emptyPdvAddress);
  /** Taxa de entrega digitada (somente Delivery). */
  const [deliveryFeeInput, setDeliveryFeeInput] = useState("");
  /** Mesas da loja (canal `table`) + mesa escolhida. */
  const [tables, setTables] = useState<RestaurantTable[]>([]);
  const [isLoadingTables, setIsLoadingTables] = useState(false);
  const [tablesError, setTablesError] = useState<string | null>(null);
  /** Quantidade de mesas fora de "livre" (null = ainda não disponível). */
  const [openTablesCount, setOpenTablesCount] = useState<number | null>(null);
  const [tableId, setTableId] = useState("");
  /** Canal Mesa: lançar na comanda (padrão) x receber agora. */
  const [payOnAccount, setPayOnAccount] = useState(true);

  // ---- Caixa --------------------------------------------------------------
  const [cash, setCash] = useState<CashRegisterState | null>(null);
  const [cashError, setCashError] = useState<string | null>(null);
  const [isLoadingCash, setIsLoadingCash] = useState(false);
  const [isCashBusy, setIsCashBusy] = useState(false);
  const [isTablesOpen, setIsTablesOpen] = useState(false);
  /** Gaveta do histórico de caixa (turnos por período). */
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  // ---- Envio / resultado --------------------------------------------------
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastSale, setLastSale] = useState<PdvReceiptData | null>(null);
  /** Bobina da térmica (58 mm = cupom estreito). */
  const [printWidth, setPrintWidth] = useState<"58" | "80">("80");
  const [autoPrint, setAutoPrint] = useState(true);
  const [isPrintingSale, setIsPrintingSale] = useState(false);

  /** Carrega o cardápio (produtos + adicionais + grupos) da loja. */
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    void (async () => {
      setIsLoadingMenu(true);
      setMenuError(null);
      try {
        const params = new URLSearchParams({ establishment_id: selectedId });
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
        setMenu(null);
        setMenuError(err instanceof Error ? err.message : "Erro inesperado.");
      } finally {
        if (active) setIsLoadingMenu(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedId]);

  /** Estado do caixa (turno aberto + resumo + última conferência). */
  const fetchCash = useCallback(async () => {
    if (!selectedId) return;
    setIsLoadingCash(true);
    try {
      const res = await fetch(
        `/api/cash-register?establishment_id=${encodeURIComponent(selectedId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as
        | CashRegisterState
        | { error?: string };
      if (!res.ok) {
        throw new Error(
          ("error" in data && data.error) || "Falha ao carregar o caixa."
        );
      }
      setCash(data as CashRegisterState);
      setCashError(null);
    } catch (err) {
      setCash(null);
      setCashError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoadingCash(false);
    }
  }, [selectedId]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (active) await fetchCash();
    })();
    return () => {
      active = false;
    };
  }, [fetchCash]);

  /**
   * Carrega as mesas da loja: alimenta o seletor do canal Mesa e o contador
   * de mesas em aberto exibido no botão do topo.
   */
  const fetchTables = useCallback(async () => {
    if (!selectedId) return;
    setIsLoadingTables(true);
    setOpenTablesCount(null);
    try {
      const res = await fetch(
        `/api/tables?establishment_id=${encodeURIComponent(selectedId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        tables?: RestaurantTable[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Falha ao carregar as mesas.");
      }
      const list = data.tables ?? [];
      setTables(list);
      setOpenTablesCount(
        list.filter((table) => table.status !== "livre").length
      );
      setTablesError(null);
    } catch (err) {
      setTables([]);
      setOpenTablesCount(null);
      setTablesError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoadingTables(false);
    }
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    (async () => {
      if (active) await fetchTables();
    })();
    return () => {
      active = false;
    };
  }, [selectedId, fetchTables]);

  /**
   * Vendas com pagamento parcial em aberto (`GET /api/pdv/payments`): alimenta
   * a lista "continuar recebimento" e o contador do modo parcial.
   */
  const fetchOpenPartials = useCallback(async () => {
    if (!selectedId) return;
    setIsLoadingPartials(true);
    try {
      const res = await fetch(
        `/api/pdv/payments?establishment_id=${encodeURIComponent(selectedId)}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as
        | (PdvPartialSalesResponse & { error?: string })
        | { error?: string };
      if (!res.ok) {
        throw new Error(
          ("error" in data && data.error) ||
            "Falha ao carregar os pagamentos parciais."
        );
      }
      const payload = data as PdvPartialSalesResponse;
      setOpenPartials(payload.sales ?? []);
      setPartialsMigrationRequired(payload.migration_required === true);
      setPartialsError(null);
    } catch (err) {
      setOpenPartials([]);
      setPartialsError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoadingPartials(false);
    }
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    (async () => {
      if (active) await fetchOpenPartials();
    })();
    return () => {
      active = false;
    };
  }, [selectedId, fetchOpenPartials]);

  /** Nome da loja para o cabeçalho do cupom. */
  const establishmentName = useMemo(
    () => establishments.find((est) => est.id === selectedId)?.name ?? "",
    [establishments, selectedId]
  );

  /** Perfil do ramo (`showHalfAndHalf` etc.) da loja selecionada. */
  const businessProfile = useMemo(
    () =>
      getBusinessProfile(
        establishments.find((est) => est.id === selectedId) ?? null
      ),
    [establishments, selectedId]
  );

  const products = useMemo(() => menu?.products ?? [], [menu]);

  /** Categorias exibidas como filtro (por `category_id`, com o nome junto). */
  const categoryChips = useMemo(() => {
    const map = new Map<string, string>();
    for (const product of products) {
      const id = product.category_id ?? "sem-categoria";
      const name = (product.category_name ?? "").trim() || "Sem categoria";
      if (!map.has(id)) map.set(id, name);
    }
    return Array.from(map, ([id, name]) => ({ id, name })).sort((a, b) =>
      a.name.localeCompare(b.name, "pt-BR")
    );
  }, [products]);

  /**
   * Produtos disponíveis para venda com busca + filtro de categoria.
   *
   * A busca aceita nome, SKU e código de barras (`lib/productSearch.ts`) e
   * ordena por relevância: bipar um código de barras coloca o item exato em
   * primeiro lugar na lista.
   */
  const visibleProducts = useMemo(() => {
    const available = products.filter((product) => {
      if (!product.is_active) return false;
      if (product.track_stock && (Number(product.stock_quantity) || 0) <= 0) {
        return false;
      }
      if (
        categoryFilter !== "all" &&
        (product.category_id ?? "sem-categoria") !== categoryFilter
      ) {
        return false;
      }
      return true;
    });
    return filterProductsBySearch(available, search);
  }, [products, search, categoryFilter]);

  /** Produtos que abrem grupos de adicionais no configurador. */
  const productIdsWithOptions = useMemo(() => {
    const addonGroups = menu?.addonGroups ?? [];
    const addons = menu?.addons ?? [];
    const ids = new Set<string>();
    for (const product of products) {
      if (buildMenuOptionGroups(product.id, addonGroups, addons).length > 0) {
        ids.add(product.id);
      }
    }
    return ids;
  }, [menu, products]);

  // ---- Totais (pré-visualização com as mesmas funções do servidor) -------
  const subtotal = useMemo(
    () =>
      roundCurrency(
        lines.reduce(
          (sum, line) => sum + lineTotalOf(lineUnitPrice(line), line.quantity),
          0
        )
      ),
    [lines]
  );

  const discountValue = parsePdvMoneyInput(discountInput);
  const discount = useMemo(
    () => computePdvDiscount(subtotal, discountType, discountValue),
    [subtotal, discountType, discountValue]
  );
  /** Taxa de entrega só existe no Delivery (nos demais canais é ignorada). */
  const requiresAddress = pdvChannelRequiresAddress(channel);
  const deliveryFee = requiresAddress ? parsePdvMoneyInput(deliveryFeeInput) : 0;
  const total = useMemo(
    () => roundCurrency(Math.max(0, subtotal - discount + deliveryFee)),
    [subtotal, discount, deliveryFee]
  );

  /**
   * Total usado no plano de pagamento: na comanda da mesa a venda fica
   * pendente (`payment_on_account`), então `0` devolve o plano vazio — sem
   * movimentos de gaveta, como o servidor faz em `POST /api/pdv/checkout`.
   */
  const planTotal = channel === "table" && payOnAccount ? 0 : total;

  const plan = useMemo(
    () =>
      planPdvPayments(
        payments.map((row) => ({
          method: row.method,
          amount: parsePdvMoneyInput(row.amountInput),
          card_brand: rowCardBrand(row),
        })),
        planTotal
      ),
    [payments, planTotal]
  );

  const enteredTotal = useMemo(
    () =>
      roundCurrency(
        payments.reduce((sum, row) => sum + parsePdvMoneyInput(row.amountInput), 0)
      ),
    [payments]
  );
  const missing = roundCurrency(Math.max(0, planTotal - enteredTotal));
  /** Opção do seletor de canal (rótulo + texto de apoio). */
  const channelOption = PDV_SERVICE_CHANNEL_OPTIONS.find(
    (option) => option.value === channel
  );
  /**
   * Venda com pagamento na hora só fecha quando o plano está válido e o valor
   * recebido cobre o total (o troco é permitido, falta não).
   */
  const hasPaymentShortfall = planTotal > 0 && (Boolean(plan.error) || missing > 0);
  /** Comanda lançada na mesa não pede forma de pagamento agora. */
  const showPayments = !(channel === "table" && payOnAccount);

  // ---- Pagamento parcial (uma parcela por vez) ------------------------------
  /** `true` enquanto há uma venda em pagamento parcial aberta na tela. */
  const isPartialLocked = partialSale !== null;
  /** Totais exibidos: a venda em parcial manda (o carrinho fica travado). */
  const effectiveSubtotal = partialSale ? partialSale.subtotal : subtotal;
  const effectiveDiscount = partialSale ? partialSale.discount : discount;
  const effectiveDeliveryFee = partialSale ? partialSale.deliveryFee : deliveryFee;
  const effectiveTotal = partialSale ? partialSale.total : total;
  /** Total / já pago / restante exibidos no modo parcial. */
  const partialTotal = partialSale ? partialSale.total : total;
  const partialPaid = partialSale ? partialSale.paidTotal : 0;
  const partialRemaining = partialSale ? partialSale.remainingTotal : total;
  const paymentModeOption = PDV_PAYMENT_MODE_OPTIONS.find(
    (option) => option.value === paymentMode
  );
  /** Bandeira efetiva da parcela (só faz sentido no cartão). */
  const partialCardBrand = inStoreCardType(partialMethod)
    ? resolvePdvCardBrand(partialCardBrandOption, partialCardBrandCustom)
    : null;
  /**
   * Texto exibido no campo "Valor a receber agora": o que o operador digitou
   * ou, enquanto não digitou, o restante (acompanha o saldo automaticamente —
   * troca para o modo parcial, item novo no carrinho, parcela recebida).
   */
  const partialAmountValue =
    partialAmountInput ?? formatPdvMoneyInput(partialRemaining);
  /** Pré-visualização da parcela com as MESMAS regras do servidor. */
  const partialPlan = useMemo(
    () =>
      planPdvPartialPayment(
        {
          amount: partialAmountValue,
          method: partialMethod,
          cashReceived: partialCashInput,
        },
        partialRemaining
      ),
    [partialAmountValue, partialMethod, partialCashInput, partialRemaining]
  );

  // ---- Ações do carrinho -------------------------------------------------
  const handleAddLine = useCallback((line: InStoreOrderLine) => {
    setLines((prev) => [
      ...prev,
      { ...line, key: createLineKey(line.productId) },
    ]);
    setConfiguring(null);
    setSubmitError(null);
  }, []);

  /**
   * Atualiza a quantidade da linha com o valor do campo editável (os botões
   * `−`/`+` do seletor também passam por aqui). Texto ainda inválido (`null`)
   * mantém o último valor válido; ao sair do campo o seletor normaliza,
   * arredonda e reenvia o número.
   */
  const setLineQuantity = useCallback((key: string, quantity: number | null) => {
    if (quantity === null) return;
    setLines((prev) =>
      prev.map((line) => {
        if (line.key !== key) return line;
        const unit = normalizeProductUnit(line.unitType);
        return { ...line, quantity: Math.min(maxQuantityFor(unit), quantity) };
      })
    );
  }, []);

  const removeLine = useCallback((key: string) => {
    setLines((prev) => prev.filter((line) => line.key !== key));
  }, []);

  /** Limpa a venda inteira (usado depois do checkout e no “Limpar”). */
  const resetSale = useCallback(() => {
    setLines([]);
    setDiscountType("value");
    setDiscountInput("");
    setPayments(initialPaymentRows());
    setPaymentMode("full");
    setPartialSale(null);
    setPartialAmountInput(null);
    setPartialCashInput("");
    setPartialCardBrandOption(PDV_CARD_BRAND_NONE);
    setPartialCardBrandCustom("");
    setCustomerName("");
    setCustomerPhone("");
    setAddress(emptyPdvAddress);
    setDeliveryFeeInput("");
    setTableId("");
    setNotes("");
    setSendToKitchen(true);
    setSubmitError(null);
  }, []);

  // ---- Ações do pagamento ------------------------------------------------
  const updatePayment = useCallback(
    (
      key: string,
      patch: Partial<
        Pick<
          PdvPaymentRow,
          "method" | "amountInput" | "cardBrandOption" | "cardBrandCustom"
        >
      >
    ) => {
      setPayments((prev) =>
        prev.map((row) => (row.key === key ? { ...row, ...patch } : row))
      );
    },
    []
  );

  /**
   * Troca a forma de pagamento da linha. Ao virar cartão a linha ganha o
   * seletor de bandeira; ao sair do cartão a bandeira é limpa para não gravar
   * `card_brand` em dinheiro/PIX.
   */
  const changePaymentMethod = useCallback(
    (key: string, method: InStorePaymentMethod) => {
      updatePayment(key, {
        method,
        ...(inStoreCardType(method)
          ? {}
          : { cardBrandOption: PDV_CARD_BRAND_NONE, cardBrandCustom: "" }),
      });
    },
    [updatePayment]
  );

  const addPaymentRow = useCallback(() => {
    setPayments((prev) => [
      ...prev,
      {
        key: createPaymentKey(),
        method: "pix_salao",
        amountInput: "",
        cardBrandOption: PDV_CARD_BRAND_NONE,
        cardBrandCustom: "",
      },
    ]);
  }, []);

  /** Botão de cédula: joga o valor na linha (ex.: cliente deu R$ 100,00). */
  const applyQuickCash = useCallback(
    (key: string, amount: number) => {
      updatePayment(key, { amountInput: formatPdvMoneyInput(amount) });
    },
    [updatePayment]
  );

  /** Atualiza um campo do endereço de entrega. */
  const updateAddress = useCallback((patch: Partial<PdvAddressInput>) => {
    setAddress((prev) => ({ ...prev, ...patch }));
  }, []);

  const removePaymentRow = useCallback((key: string) => {
    setPayments((prev) =>
      prev.length <= 1 ? prev : prev.filter((row) => row.key !== key)
    );
  }, []);

  /** Preenche a linha com o que ainda falta receber. */
  const fillRemaining = useCallback(
    (key: string) => {
      setPayments((prev) => {
        const others = prev
          .filter((row) => row.key !== key)
          .reduce((sum, row) => sum + parsePdvMoneyInput(row.amountInput), 0);
        const remaining = roundCurrency(Math.max(0, total - others));
        if (remaining <= 0) return prev;
        return prev.map((row) =>
          row.key === key
            ? { ...row, amountInput: remaining.toFixed(2).replace(".", ",") }
            : row
        );
      });
    },
    [total]
  );

  // ---- Pagamento parcial (registrar parcela / retomar / sair) --------------
  /**
   * Registra UMA parcela do pagamento parcial (`POST /api/pdv/payments`).
   *
   * Sem venda aberta (`partialSale` nulo), o servidor cria o pedido na primeira
   * parcela com as mesmas regras do checkout; nas seguintes manda o `order_id`
   * e só o valor/forma da parcela. Quando o saldo zera (`settled`), a venda é
   * quitada, o cupom final é montado com TODAS as parcelas e o carrinho é
   * limpo; antes disso o pedido fica com `payment_status = 'parcial'`.
   */
  const handleRegisterPartialPayment = useCallback(async () => {
    if (!selectedId || isSubmitting) return;
    if (partialPlan.error) {
      setSubmitError(partialPlan.error);
      return;
    }
    if (!partialSale) {
      if (lines.length === 0) {
        setSubmitError("Adicione ao menos um item à venda.");
        return;
      }
      if (channel === "delivery") {
        if (!customerName.trim()) {
          setSubmitError("Informe o nome do cliente para a entrega.");
          return;
        }
        if (!customerPhone.trim()) {
          setSubmitError("Informe o telefone do cliente para a entrega.");
          return;
        }
        if (!isPdvAddressComplete(address)) {
          setSubmitError("Informe o endereço de entrega (rua, número e bairro).");
          return;
        }
      }
      if (channel === "table" && !tableId) {
        setSubmitError("Selecione a mesa que vai receber o pedido.");
        return;
      }
    }

    setIsSubmitting(true);
    setSubmitError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/pdv/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: selectedId,
          ...(partialSale
            ? { order_id: partialSale.orderId }
            : {
                items: lines.map((line) => ({
                  productId: line.productId,
                  quantity: line.quantity,
                  addonIds: line.addonIds,
                  // Meio a meio só é enviado com os DOIS sabores (a API revalida).
                  ...(line.halfHalfFlavorIds.length === 2
                    ? { halfHalfFlavorIds: line.halfHalfFlavorIds }
                    : {}),
                  notes: line.notes,
                })),
                discount_type: discountType,
                discount_value: discountValue,
                service_channel: channel,
                customer_name: customerName.trim(),
                customer_phone: requiresAddress ? customerPhone.trim() : "",
                customer_address: requiresAddress ? address : null,
                delivery_fee: requiresAddress ? deliveryFee : 0,
                table_id: channel === "table" ? tableId : undefined,
                // Venda parcial nunca vai para a comanda da mesa.
                payment_on_account: false,
                notes: notes.trim(),
                send_to_kitchen: sendToKitchen,
              }),
          payment_method: partialMethod,
          amount: partialPlan.amount,
          ...(partialPlan.cashReceived !== null
            ? { cash_received: partialPlan.cashReceived }
            : {}),
          ...(partialCardBrand ? { card_brand: partialCardBrand } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as
        | (PdvPartialPaymentResult & { error?: string })
        | { error?: string };
      if (!res.ok) {
        throw new Error(
          ("error" in data && data.error) ||
            "Falha ao registrar o pagamento parcial."
        );
      }
      const result = data as PdvPartialPaymentResult;
      const payments = partialPaymentsFromApi(result.payments ?? []);
      const linesSnapshot = partialSale
        ? partialSale.lines
        : receiptLinesFromCart(lines);
      const addressText = result.customer_address
        ? formatPdvAddress(result.customer_address) || null
        : null;
      const snapshot: PdvPartialSaleSnapshot = {
        orderId: result.order_id,
        orderNumber: result.order_number,
        senha: result.senha ?? partialSale?.senha ?? null,
        createdAt: result.created_at,
        serviceChannel: result.service_channel,
        tableLabel: result.table_label,
        customerName: result.customer_name,
        customerPhone: result.customer_phone,
        deliveryAddress: addressText,
        notes: result.notes,
        lines: linesSnapshot,
        subtotal: result.subtotal,
        discount: result.discount,
        deliveryFee: result.delivery_fee,
        total: result.total,
        paidTotal: result.paid_total,
        remainingTotal: result.remaining_total,
        payments,
      };

      // Próxima parcela: valor volta a "restante" (ou é limpo ao quitar) e
      // forma/bandeira voltam ao padrão.
      setPartialAmountInput(null);
      setPartialCashInput("");
      setPartialCardBrandOption(PDV_CARD_BRAND_NONE);
      setPartialCardBrandCustom("");
      void fetchCash();

      if (result.settled) {
        // Saldo zerado: venda quitada — cupom final com as parcelas + limpeza.
        const totalChange = roundCurrency(
          payments.reduce((sum, p) => sum + (p.changeAmount ?? 0), 0)
        );
        const received = roundCurrency(result.total + totalChange);
        setLastSale({
          orderId: result.order_id,
          orderNumber: result.order_number,
          senha: snapshot.senha,
          createdAt: result.created_at,
          serviceChannel: result.service_channel,
          tableLabel: result.table_label,
          // O dinheiro já entrou: o cupom sai como quitado mesmo que a baixa
          // do pedido tenha falhado (`settle_warning` avisa no feedback).
          paymentStatus: "pago",
          customerName: result.customer_name,
          customerPhone: result.customer_phone,
          deliveryAddress: addressText,
          notes: result.notes,
          lines: linesSnapshot,
          subtotal: result.subtotal,
          discount: result.discount,
          deliveryFee: result.delivery_fee,
          total: result.total,
          payments: payments.map((payment) => ({
            method: payment.method,
            amount: payment.amount,
            cardType: payment.cardType,
            cardBrand: payment.cardBrand,
          })),
          received,
          change: totalChange,
          changeFor: totalChange > 0 ? received : null,
          cashWarning: result.cash_warning,
        });
        const agentQueued = result.print_queued === true;
        setFeedback(
          `${snapshot.senha ? `Senha ${snapshot.senha} · ` : ""}Venda ${
            result.order_number
          } quitada em ${payments.length} pagamento(s) · ${formatPdvCurrency(
            result.total
          )}${
            totalChange > 0 ? ` · troco ${formatPdvCurrency(totalChange)}` : ""
          }${result.settle_warning ? ` · ${result.settle_warning}` : ""}${
            result.cash_warning ? ` · ${result.cash_warning}` : ""
          }${agentQueued ? " · cupom na fila ESC/POS" : ""}`
        );
        resetSale();
        void fetchOpenPartials();
        if (autoPrint && !agentQueued) {
          window.setTimeout(() => {
            window.print();
          }, 300);
        }
      } else {
        setPartialSale(snapshot);
        setFeedback(
          `Recebido ${formatPdvCurrency(result.paid_now)} em ${paymentMethodLabel(
            result.payment_method,
            null,
            result.card_brand,
            result.card_type
          )}${
            result.change > 0
              ? ` (troco ${formatPdvCurrency(result.change)})`
              : ""
          } · restam ${formatPdvCurrency(
            result.remaining_total
          )} · venda ${result.order_number} parcialmente paga.${
            result.cash_warning ? ` ${result.cash_warning}` : ""
          }`
        );
        void fetchOpenPartials();
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSubmitting(false);
    }
  }, [
    selectedId,
    isSubmitting,
    partialPlan,
    partialSale,
    partialMethod,
    partialCardBrand,
    lines,
    channel,
    customerName,
    customerPhone,
    address,
    requiresAddress,
    deliveryFee,
    tableId,
    discountType,
    discountValue,
    notes,
    sendToKitchen,
    resetSale,
    fetchCash,
    fetchOpenPartials,
    autoPrint,
  ]);

  /**
   * Retoma uma venda com pagamento parcial em aberto (`GET /api/pdv/payments`):
   * o carrinho passa a exibir os itens do pedido (travado) e o modo vira
   * "Pagamento parcial / dividir" com o saldo restante.
   */
  const resumePartialSale = useCallback((sale: PdvPartialSale) => {
    setPaymentMode("partial");
    setPartialAmountInput(null);
    // Reflete no formulário (travado) o que está gravado no pedido: canal,
    // cliente, desconto e taxa — assim os totais do carrinho batem com a venda.
    setChannel(
      PDV_SERVICE_CHANNEL_OPTIONS.find(
        (option) => option.value === sale.service_channel
      )?.value ?? "counter"
    );
    setCustomerName(sale.customer_name ?? "");
    setCustomerPhone(sale.customer_phone ?? "");
    setNotes(sale.notes ?? "");
    setDiscountType("value");
    setDiscountInput(sale.discount > 0 ? formatPdvMoneyInput(sale.discount) : "");
    setDeliveryFeeInput(
      sale.delivery_fee > 0 ? formatPdvMoneyInput(sale.delivery_fee) : ""
    );
    setPartialSale({
      orderId: sale.order_id,
      orderNumber: sale.order_number,
      senha: sale.senha,
      createdAt: sale.created_at,
      serviceChannel: sale.service_channel,
      tableLabel: sale.table_label,
      customerName: sale.customer_name,
      customerPhone: sale.customer_phone,
      deliveryAddress: sale.customer_address
        ? formatPdvAddress(sale.customer_address) || null
        : null,
      notes: sale.notes,
      lines: receiptLinesFromOrderItems(sale.items ?? []),
      subtotal: sale.subtotal,
      discount: sale.discount,
      deliveryFee: sale.delivery_fee,
      total: sale.total,
      paidTotal: sale.paid_total,
      remainingTotal: sale.remaining_total,
      payments: partialPaymentsFromApi(sale.payments ?? []),
    });
    setLines(cartLinesFromOrderItems(sale.items ?? []));
    setSubmitError(null);
    setFeedback(
      `Venda ${sale.order_number} retomada · já pago ${formatPdvCurrency(
        sale.paid_total
      )} · restam ${formatPdvCurrency(sale.remaining_total)}.`
    );
  }, []);

  /**
   * Encerra a tela de uma venda parcialmente paga sem quitá-la: o pedido fica
   * com `payment_status = 'parcial'` ("Parcialmente pago") e o que já entrou no
   * caixa permanece — a venda continua na lista de parciais em aberto.
   */
  const handleLeavePartialSale = useCallback(() => {
    if (!partialSale) return;
    const pending = partialSale;
    resetSale();
    void fetchOpenPartials();
    setFeedback(
      `Venda ${pending.orderNumber} ficou PARCIALMENTE PAGA: ${formatPdvCurrency(
        pending.paidTotal
      )} recebidos de ${formatPdvCurrency(
        pending.total
      )} · restam ${formatPdvCurrency(
        pending.remainingTotal
      )}. Status do pedido: "Parcialmente pago" — retome em "Pagamentos parciais em aberto".`
    );
  }, [partialSale, resetSale, fetchOpenPartials]);

  // ---- Caixa (abrir / sangria / suprimento / fechar) ---------------------
  /**
   * Executa a ação de caixa. Devolve a mensagem de sucesso (o painel fecha o
   * diálogo) ou `null` quando falhou — o erro fica em `cashError`.
   */
  const handleCashAction = useCallback(
    async (
      action: PdvCashAction,
      payload: Record<string, unknown>
    ): Promise<string | null> => {
      if (!selectedId) return null;
      setIsCashBusy(true);
      setCashError(null);
      try {
        const res = await fetch("/api/cash-register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            establishment_id: selectedId,
            action,
            ...payload,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          state?: CashRegisterState;
          message?: string;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? "Falha ao atualizar o caixa.");
        }
        if (data.state) setCash(data.state);
        const message = data.message ?? "Caixa atualizado.";
        setFeedback(message);
        return message;
      } catch (err) {
        setCashError(err instanceof Error ? err.message : "Erro inesperado.");
        return null;
      } finally {
        setIsCashBusy(false);
      }
    },
    [selectedId]
  );

  // ---- Fechamento da venda ----------------------------------------------
  const handleCheckout = useCallback(async () => {
    if (!selectedId || isSubmitting) return;
    if (lines.length === 0) {
      setSubmitError("Adicione ao menos um item à venda.");
      return;
    }
    if (plan.error) {
      setSubmitError(plan.error);
      return;
    }
    if (channel === "delivery") {
      if (!customerName.trim()) {
        setSubmitError("Informe o nome do cliente para a entrega.");
        return;
      }
      if (!customerPhone.trim()) {
        setSubmitError("Informe o telefone do cliente para a entrega.");
        return;
      }
      if (!isPdvAddressComplete(address)) {
        setSubmitError("Informe o endereço de entrega (rua, número e bairro).");
        return;
      }
    }
    if (channel === "table" && !tableId) {
      setSubmitError("Selecione a mesa que vai receber o pedido.");
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/pdv/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishment_id: selectedId,
          items: lines.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            addonIds: line.addonIds,
            // Meio a meio só é enviado com os DOIS sabores (a API revalida).
            ...(line.halfHalfFlavorIds.length === 2
              ? { halfHalfFlavorIds: line.halfHalfFlavorIds }
              : {}),
            notes: line.notes,
          })),
          discount_type: discountType,
          discount_value: discountValue,
          service_channel: channel,
          payments: payments
            .map((row) => ({
              method: row.method,
              amount: parsePdvMoneyInput(row.amountInput),
              card_brand: rowCardBrand(row),
            }))
            .filter((row) => row.amount > 0),
          customer_name: customerName.trim(),
          customer_phone: requiresAddress ? customerPhone.trim() : "",
          customer_address: requiresAddress ? address : null,
          delivery_fee: requiresAddress ? deliveryFee : 0,
          table_id: channel === "table" ? tableId : undefined,
          payment_on_account:
            channel === "table" ? payOnAccount : undefined,
          notes: notes.trim(),
          send_to_kitchen: sendToKitchen,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as
        | (PdvCheckoutResult & { error?: string })
        | { error?: string };
      if (!res.ok) {
        throw new Error(
          ("error" in data && data.error) || "Falha ao finalizar a venda."
        );
      }
      const result = data as PdvCheckoutResult;

      // Snapshot do carrinho ANTES de limpar, para o cupom (e a reimpressão).
      const receiptLines = receiptLinesFromCart(lines);

      setLastSale({
        orderId: result.order_id,
        orderNumber: result.order_number,
        senha: result.senha,
        createdAt: result.created_at,
        serviceChannel: result.service_channel,
        tableLabel: result.table_label,
        paymentStatus: result.payment_status,
        customerName: result.customer_name,
        customerPhone: result.customer_phone,
        deliveryAddress: result.customer_address
          ? formatPdvAddress(result.customer_address) || null
          : null,
        notes: notes.trim() || null,
        lines: receiptLines,
        subtotal: result.subtotal,
        discount: result.discount,
        deliveryFee: result.delivery_fee,
        total: result.total,
        payments: result.payments.map((payment) => ({
          method: payment.method,
          amount: payment.amount,
          cardType: payment.card_type,
          cardBrand: payment.card_brand,
        })),
        received: result.received,
        change: result.change,
        changeFor: result.change_for,
        cashWarning: result.cash_warning,
      });

      const agentQueued = result.print_queued === true;
      setFeedback(
        `${result.senha ? `Senha ${result.senha} · ` : ""}Venda ${
          result.order_number
        } finalizada em ${formatPdvCurrency(result.total)}${
          result.change > 0
            ? ` · troco ${formatPdvCurrency(result.change)}`
            : ""
        }${result.cash_warning ? ` · ${result.cash_warning}` : ""}${
          agentQueued ? " · cupom na fila ESC/POS" : ""
        }`
      );

      resetSale();
      void fetchCash();
      if (channel === "table") void fetchTables();

      // Impressão automática: se o servidor já enfileirou o ESC/POS, não chama
      // o navegador (evita cupom duplicado). Sem job, mantém o fallback atual.
      if (autoPrint && !agentQueued) {
        window.setTimeout(() => {
          window.print();
        }, 300);
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsSubmitting(false);
    }
  }, [
    selectedId,
    isSubmitting,
    lines,
    plan,
    discountType,
    discountValue,
    payments,
    customerName,
    customerPhone,
    address,
    requiresAddress,
    deliveryFee,
    channel,
    tableId,
    payOnAccount,
    notes,
    sendToKitchen,
    resetSale,
    fetchCash,
    fetchTables,
    autoPrint,
  ]);

  /**
   * Reimpressão do último cupom: tenta a fila ESC/POS; sem setor ativo (ou em
   * erro/migração pendente) mantém o fallback atual pelo navegador.
   */
  const handlePrintLastSale = useCallback(async () => {
    if (!lastSale || isPrintingSale) return;
    const sale = lastSale;
    if (sale.orderId) {
      setIsPrintingSale(true);
      try {
        const outcome = await requestOrderPrint({
          establishmentId: selectedId,
          orderId: sale.orderId,
          stationKey: "counter",
          jobType: "order",
          context: {
            senha: sale.senha,
            service_channel: sale.serviceChannel,
            payments: sale.payments.map((payment) => ({
              method: payment.method,
              amount: payment.amount,
              card_type: payment.cardType,
              card_brand: payment.cardBrand,
            })),
            received: sale.received,
            change: sale.change,
            delivery_address: sale.deliveryAddress,
            cash_warning: sale.cashWarning,
          },
        });
        if (outcome.queued > 0) {
          setFeedback("Cupom enviado para a fila ESC/POS do agente local.");
          return;
        }
      } finally {
        setIsPrintingSale(false);
      }
    }
    window.print();
  }, [lastSale, selectedId, isPrintingSale]);

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-4 sm:p-6 lg:p-8">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              PDV de balcão
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Escolha o canal (balcão, retirada, delivery ou mesa), monte o
              carrinho no {businessProfile.catalogLabel.toLowerCase()}, receba
              tudo de uma vez ou em pagamentos parciais/múltiplas formas (com
              bandeira do cartão), calcule o troco e imprima o cupom não fiscal
              na térmica.
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            {isSuperAdmin && (
              <div>
                <label
                  htmlFor="pdv-estabelecimento"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-slate-500"
                >
                  Estabelecimento
                </label>
                <select
                  id="pdv-estabelecimento"
                  value={selectedId ?? ""}
                  onChange={(event) => select(event.target.value)}
                  disabled={isLoadingEst || establishments.length === 0}
                  className="min-w-56 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 shadow-sm outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 disabled:opacity-60"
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
              onClick={() => setIsTablesOpen(true)}
              disabled={!selectedId}
              title={
                openTablesCount === null
                  ? "Mesas em aberto"
                  : `${openTablesCount} mesa(s) em aberto`
              }
              className="group inline-flex h-11 items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-800 shadow-sm transition hover:border-emerald-300 hover:bg-emerald-50/60 hover:text-emerald-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-5 w-5 shrink-0 text-emerald-600 transition group-hover:text-emerald-700"
              >
                <rect x="4" y="4" width="7" height="7" rx="1.5" />
                <rect x="13" y="4" width="7" height="7" rx="1.5" />
                <rect x="4" y="13" width="7" height="7" rx="1.5" />
                <rect x="13" y="13" width="7" height="7" rx="1.5" />
              </svg>
              <span className="whitespace-nowrap">Mesas em aberto</span>
              {openTablesCount !== null && (
                <span
                  className={`inline-flex min-w-6 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] font-bold tabular-nums ring-1 ring-inset ${
                    openTablesCount > 0
                      ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
                      : "bg-slate-100 text-slate-500 ring-slate-200"
                  }`}
                >
                  {openTablesCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {estError && (
          <p className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
            {estError}
          </p>
        )}

        <PdvCashPanel
          state={cash}
          isLoading={isLoadingCash}
          isBusy={isCashBusy}
          error={cashError}
          onAction={handleCashAction}
          onRefresh={() => void fetchCash()}
          onOpenHistory={() => setIsHistoryOpen(true)}
        />

        {feedback && (
          <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
            {feedback}
          </p>
        )}

        {submitError && (
          <p className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
            {submitError}
          </p>
        )}

        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
          <section className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  {businessProfile.catalogLabel}
                </h2>
                {!isLoadingMenu && !menuError && (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-600">
                    {visibleProducts.length} item(ns)
                  </span>
                )}
              </div>
              <div className="relative w-full sm:w-64">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.8}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.2-3.2" />
                </svg>
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    // Leitor de código de barras: digita os dígitos e manda
                    // Enter. Com código/SKU exato, o item abre direto no
                    // configurador (sem clique na lista).
                    const match = findExactProductByCode(visibleProducts, search);
                    if (!match) return;
                    event.preventDefault();
                    if (isPartialLocked) return;
                    setConfiguring(match);
                    setSearch("");
                  }}
                  placeholder="Nome, SKU ou código de barras…"
                  aria-label={`Buscar item no ${businessProfile.catalogLabel.toLowerCase()} por nome, SKU ou código de barras`}
                  className="w-full rounded-xl border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
                />
              </div>
            </div>

            {categoryChips.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {[{ id: "all", name: "Todos" }, ...categoryChips].map((chip) => {
                  const active = categoryFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setCategoryFilter(chip.id)}
                      aria-pressed={active}
                      className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 ${
                        active
                          ? "border-slate-900 bg-slate-900 text-white shadow-sm"
                          : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      {chip.name}
                    </button>
                  );
                })}
              </div>
            )}

            {menuError ? (
              <p className="mt-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
                {menuError}
              </p>
            ) : isLoadingMenu ? (
              <p className="mt-3 text-sm text-slate-500">
                Carregando {businessProfile.catalogLabel.toLowerCase()}…
              </p>
            ) : visibleProducts.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-sm text-slate-500">
                Nenhum item disponível para os filtros escolhidos.
              </p>
            ) : (
              <ul className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {visibleProducts.map((product) => {
                  const hasOptions = productIdsWithOptions.has(product.id);
                  const unit = normalizeProductUnit(product.unit_type);
                  const stock =
                    product.track_stock === true
                      ? unit === "un"
                        ? Math.max(0, Math.floor(Number(product.stock_quantity) || 0))
                        : Math.max(0, Number(product.stock_quantity) || 0)
                      : null;
                  return (
                    <li key={product.id} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => setConfiguring(product)}
                        disabled={isPartialLocked}
                        className="group flex h-full w-full flex-col gap-2 rounded-xl border border-slate-200 bg-white p-3 text-left shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition duration-150 hover:-translate-y-0.5 hover:border-emerald-300 hover:bg-emerald-50/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 focus-visible:ring-offset-1 active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:border-slate-200 disabled:hover:bg-white disabled:hover:shadow-none"
                      >
                        <span className="line-clamp-2 text-sm font-semibold leading-snug text-slate-900 transition group-hover:text-emerald-800">
                          {product.name}
                        </span>
                        {(product.sku || product.barcode) && (
                          <span className="truncate text-[10px] font-medium tabular-nums text-slate-400">
                            {[product.sku, product.barcode]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        )}
                        {(hasOptions || stock !== null) && (
                          <span className="flex flex-wrap items-center gap-1">
                            {hasOptions && (
                              <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                + adicionais
                              </span>
                            )}
                            {stock !== null && (
                              <span
                                className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                                  stock <= 5
                                    ? "bg-amber-50 text-amber-700"
                                    : "bg-slate-100 text-slate-600"
                                }`}
                              >
                                estoque {formatQuantity(stock, unit)}
                                {unit === "un" ? "" : ` ${PRODUCT_UNIT_LABELS[unit]}`}
                              </span>
                            )}
                          </span>
                        )}
                        <span className="mt-auto flex items-center justify-between gap-2 border-t border-slate-100 pt-2">
                          <span className="text-sm font-bold tabular-nums text-emerald-700">
                            {formatUnitPrice(Number(product.price) || 0, unit)}
                          </span>
                          <span
                            aria-hidden="true"
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold leading-none text-white opacity-0 transition group-hover:opacity-100"
                          >
                            +
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="flex min-w-0 flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <header className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Venda atual
                </h2>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Revise os itens, o pagamento e finalize.
                </p>
              </div>
              <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-600">
                {lines.length} item(ns)
              </span>
            </header>

            {/* ---- Itens ---- */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-2.5">
              {lines.length === 0 ? (
                <p className="rounded-lg border border-dashed border-slate-200 bg-white p-4 text-center text-sm text-slate-500">
                  Toque em um item do {businessProfile.catalogLabel.toLowerCase()}{" "}
                  para começar a venda.
                </p>
              ) : (
                <fieldset disabled={isPartialLocked} className="min-w-0">
                <ul className="space-y-2">
                  {lines.map((line) => {
                    const unit = normalizeProductUnit(line.unitType);
                    const lineTotal = lineTotalOf(
                      lineUnitPrice(line),
                      line.quantity
                    );
                    return (
                    <li
                      key={line.key}
                      className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="break-words text-sm font-semibold leading-snug text-slate-900">
                            {line.name}
                          </p>
                          {line.halfHalfFlavorIds.length === 2 && (
                            <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                              {line.halfHalfLabel}
                            </p>
                          )}
                          {line.addons.length > 0 && (
                            <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
                              {line.addons
                                .map((addon) => addon.name)
                                .join(", ")}
                            </p>
                          )}
                          {line.notes.trim() && (
                            <p className="mt-0.5 text-[11px] leading-snug text-amber-700">
                              Obs: {line.notes}
                            </p>
                          )}
                        </div>
                        {/* Edição direta: o campo aceita o valor digitado e
                            normaliza ao sair; `−` no piso remove a linha. */}
                        <QuantityStepper
                          unit={unit}
                          value={line.quantity}
                          onChange={(next) => setLineQuantity(line.key, next)}
                          max={maxQuantityFor(unit)}
                          itemLabel={line.name}
                          size="sm"
                          onRemoveAtMin={() => removeLine(line.key)}
                          className="shrink-0"
                        />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-slate-100 pt-2 text-xs">
                        <span className="tabular-nums text-slate-500">
                          {formatUnitPrice(lineUnitPrice(line), unit)}
                          {unit === "un" ? " un." : ""}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold tabular-nums text-slate-900">
                            {formatPdvCurrency(lineTotal)}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeLine(line.key)}
                            aria-label={`Remover ${line.name}`}
                            className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-rose-600 transition hover:bg-rose-50 hover:text-rose-700"
                          >
                            remover
                          </button>
                        </div>
                      </div>
                    </li>
                    );
                  })}
                </ul>
                </fieldset>
              )}
            </div>

            {/* ---- Canal & cliente / endereço / mesa ---- */}
            <fieldset
              disabled={isPartialLocked}
              className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3 disabled:opacity-70"
            >
              <div>
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Canal de atendimento
                </p>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {PDV_SERVICE_CHANNEL_OPTIONS.map((option) => {
                    const active = channel === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setChannel(option.value)}
                        aria-pressed={active}
                        className={`flex min-h-10 items-center justify-center rounded-lg border px-2 py-2 text-center text-xs font-semibold leading-tight transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 ${
                          active
                            ? "border-emerald-500 bg-white text-emerald-800 shadow-sm ring-1 ring-emerald-500/20"
                            : "border-slate-200 bg-white/70 text-slate-600 hover:border-slate-300 hover:bg-white"
                        }`}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
                {channelOption && (
                  <p className="mt-1.5 text-[11px] leading-snug text-slate-500">
                    {channelOption.description}
                  </p>
                )}
              </div>

              {/* ---- Cliente / endereço / mesa ---- */}
              <div className="space-y-2 border-t border-slate-200 pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Cliente
                </p>
                <input
                  type="text"
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                  placeholder={
                    requiresAddress
                      ? "Nome do cliente (obrigatório)"
                      : "Nome do cliente (opcional)"
                  }
                  aria-label="Nome do cliente"
                  className={`w-full ${PDV_FIELD_CLASS}`}
                />

              {requiresAddress && (
                <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-2.5">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Entrega
                  </p>
                  <input
                    type="tel"
                    value={customerPhone}
                    onChange={(event) => setCustomerPhone(event.target.value)}
                    placeholder="Telefone do cliente (obrigatório)"
                    aria-label="Telefone do cliente"
                    className={`w-full ${PDV_FIELD_CLASS}`}
                  />
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      type="text"
                      value={address.street ?? ""}
                      onChange={(event) =>
                        updateAddress({ street: event.target.value })
                      }
                      placeholder="Rua (obrigatório)"
                      aria-label="Rua"
                      className={`min-w-0 flex-1 ${PDV_FIELD_CLASS}`}
                    />
                    <input
                      type="text"
                      value={address.number ?? ""}
                      onChange={(event) =>
                        updateAddress({ number: event.target.value })
                      }
                      placeholder="Nº"
                      aria-label="Número"
                      className={`w-16 shrink-0 ${PDV_FIELD_SMALL_CLASS}`}
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      type="text"
                      value={address.neighborhood ?? ""}
                      onChange={(event) =>
                        updateAddress({ neighborhood: event.target.value })
                      }
                      placeholder="Bairro (obrigatório)"
                      aria-label="Bairro"
                      className={`min-w-0 flex-1 ${PDV_FIELD_CLASS}`}
                    />
                    <input
                      type="text"
                      value={address.complement ?? ""}
                      onChange={(event) =>
                        updateAddress({ complement: event.target.value })
                      }
                      placeholder="Compl."
                      aria-label="Complemento"
                      className={`w-24 shrink-0 ${PDV_FIELD_SMALL_CLASS}`}
                    />
                  </div>
                  <input
                    type="text"
                    value={address.reference ?? ""}
                    onChange={(event) =>
                      updateAddress({ reference: event.target.value })
                    }
                    placeholder="Ponto de referência (opcional)"
                    aria-label="Ponto de referência"
                    className={`w-full ${PDV_FIELD_CLASS}`}
                  />
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      type="text"
                      value={address.city ?? ""}
                      onChange={(event) =>
                        updateAddress({ city: event.target.value })
                      }
                      placeholder="Cidade"
                      aria-label="Cidade"
                      className={`min-w-24 flex-1 ${PDV_FIELD_CLASS}`}
                    />
                    <input
                      type="text"
                      value={address.state ?? ""}
                      onChange={(event) =>
                        updateAddress({ state: event.target.value })
                      }
                      placeholder="UF"
                      aria-label="UF"
                      className={`w-14 shrink-0 uppercase ${PDV_FIELD_SMALL_CLASS}`}
                    />
                    <input
                      type="text"
                      value={address.zip_code ?? ""}
                      onChange={(event) =>
                        updateAddress({ zip_code: event.target.value })
                      }
                      placeholder="CEP"
                      aria-label="CEP"
                      className={`w-24 shrink-0 ${PDV_FIELD_SMALL_CLASS}`}
                    />
                  </div>
                  <div className="flex items-center gap-2 pt-0.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Taxa
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={deliveryFeeInput}
                      onChange={(event) =>
                        setDeliveryFeeInput(event.target.value)
                      }
                      placeholder="Taxa de entrega (R$)"
                      aria-label="Taxa de entrega"
                      className={`ml-auto w-36 shrink-0 text-right tabular-nums ${PDV_FIELD_CLASS}`}
                    />
                  </div>
                  {isPdvAddressComplete(address) ? (
                    <p className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] leading-snug text-slate-600">
                      {formatPdvAddress(address)}
                    </p>
                  ) : (
                    <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-800">
                      Informe rua, número e bairro para entregar.
                    </p>
                  )}
                </div>
              )}

              {channel === "table" && (
                <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2.5">
                  <label
                    htmlFor="pdv-mesa-select"
                    className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
                  >
                    Mesa
                  </label>
                  <select
                    id="pdv-mesa-select"
                    value={tableId}
                    onChange={(event) => setTableId(event.target.value)}
                    aria-label="Mesa da venda"
                    className={`w-full ${PDV_SELECT_CLASS}`}
                  >
                    <option value="">
                      {isLoadingTables
                        ? "Carregando mesas…"
                        : "Selecione a mesa…"}
                    </option>
                    {tables.map((table) => (
                      <option key={table.id} value={table.id}>
                        {table.label}
                        {table.status && table.status !== "livre"
                          ? ` · ${table.status}`
                          : ""}
                      </option>
                    ))}
                  </select>
                  {tablesError && (
                    <p className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-[11px] text-rose-700">
                      {tablesError}
                    </p>
                  )}
                  <label className="flex items-start gap-2 rounded-lg bg-slate-50 p-2 text-xs leading-snug text-slate-600">
                    <input
                      type="checkbox"
                      checked={payOnAccount}
                      onChange={(event) => setPayOnAccount(event.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-emerald-600"
                    />
                    <span>
                      Lançar na comanda{" "}
                      <span className="text-slate-500">
                        (pagar no fechamento da conta)
                      </span>
                    </span>
                  </label>
                </div>
              )}
              </div>
            </fieldset>

            {/* ---- Desconto & pagamento ---- */}
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
              <fieldset disabled={isPartialLocked} className="min-w-0">
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Desconto
                </p>
                <div className="grid grid-cols-[88px_minmax(0,1fr)] gap-2">
                  <select
                    value={discountType}
                    onChange={(event) =>
                      setDiscountType(
                        event.target.value === "percent" ? "percent" : "value"
                      )
                    }
                    aria-label="Tipo de desconto"
                    className={`w-full ${PDV_SELECT_CLASS}`}
                  >
                    <option value="value">R$</option>
                    <option value="percent">%</option>
                  </select>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={discountInput}
                    onChange={(event) => setDiscountInput(event.target.value)}
                    placeholder={
                      discountType === "percent"
                        ? "Desconto (%)"
                        : "Desconto (R$)"
                    }
                    className={`w-full tabular-nums ${PDV_FIELD_CLASS}`}
                  />
                </div>
              </fieldset>

              {/* ---- Pagamento (a comanda da mesa pode ficar para o fechamento) ---- */}
              {showPayments && (
                <div className="space-y-2 border-t border-slate-200 pt-2.5">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Pagamento
                  </p>

                  {/* Seletor: "Pagar tudo" (rápido) x "Pagamento parcial / dividir" */}
                  <div
                    role="group"
                    aria-label="Modo de pagamento"
                    className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1"
                  >
                    {PDV_PAYMENT_MODE_OPTIONS.map((option) => {
                      const active = paymentMode === option.value;
                      const locked = isPartialLocked && option.value === "full";
                      // Sem valor a receber (carrinho vazio/cortesia) não há
                      // parcela para registrar: fecha pelo "Pagar tudo".
                      const noValue =
                        option.value === "partial" &&
                        !partialSale &&
                        total <= 0;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => {
                            setPaymentMode(option.value);
                            // Novo modo: o campo "Valor a receber agora" volta
                            // a acompanhar o restante e o troco é limpo.
                            setPartialAmountInput(null);
                            setPartialCashInput("");
                          }}
                          disabled={locked || noValue || isSubmitting}
                          aria-pressed={active}
                          className={`flex min-h-9 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-center text-[11px] font-semibold leading-tight transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 disabled:cursor-not-allowed disabled:opacity-50 ${
                            active
                              ? "bg-white text-slate-900 shadow"
                              : "text-slate-500 hover:text-slate-800"
                          }`}
                        >
                          {option.label}
                          {option.value === "partial" &&
                            openPartials.length > 0 && (
                              <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-amber-100 px-1 text-[10px] font-bold tabular-nums text-amber-800 ring-1 ring-inset ring-amber-200">
                                {openPartials.length}
                              </span>
                            )}
                        </button>
                      );
                    })}
                  </div>
                  {paymentModeOption && (
                    <p className="text-[11px] leading-snug text-slate-500">
                      {paymentModeOption.hint}
                    </p>
                  )}

                  {paymentMode === "full" ? (
                    <>
                  <ul className="space-y-2">
                    {payments.map((row) => (
                      <li
                        key={row.key}
                        className="rounded-lg border border-slate-200 bg-white p-2 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                      >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={row.method}
                        onChange={(event) =>
                          changePaymentMethod(
                            row.key,
                            normalizeInStorePaymentMethod(event.target.value)
                          )
                        }
                        aria-label="Forma de pagamento"
                        className={`min-w-[120px] flex-1 ${PDV_SELECT_CLASS}`}
                      >
                        {IN_STORE_PAYMENT_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={row.amountInput}
                        onChange={(event) =>
                          updatePayment(row.key, {
                            amountInput: event.target.value,
                          })
                        }
                        placeholder="0,00"
                        aria-label="Valor recebido"
                        className={`w-24 shrink-0 text-right font-semibold tabular-nums ${PDV_FIELD_SMALL_CLASS}`}
                      />
                      <button
                        type="button"
                        onClick={() => fillRemaining(row.key)}
                        title="Preencher com o que falta"
                        aria-label="Preencher com o que falta"
                        className="h-9 w-9 shrink-0 rounded-lg border border-slate-300 bg-white text-sm font-bold text-slate-600 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700"
                      >
                        =
                      </button>
                      {payments.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removePaymentRow(row.key)}
                          aria-label="Remover forma de pagamento"
                          title="Remover forma de pagamento"
                          className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg text-lg leading-none text-rose-600 transition hover:bg-rose-50 hover:text-rose-700"
                        >
                          ×
                        </button>
                      )}
                    </div>

                    {row.method === "dinheiro" && (
                      <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-slate-100 pt-2">
                        <span className="text-[11px] text-slate-500">
                          Recebido:
                        </span>
                        {PDV_CASH_QUICK_AMOUNTS.map((amount) => (
                          <button
                            key={amount}
                            type="button"
                            onClick={() => applyQuickCash(row.key, amount)}
                            title={`Cliente entregou R$ ${amount},00`}
                            className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold tabular-nums text-slate-600 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700"
                          >
                            R$ {amount}
                          </button>
                        ))}
                      </div>
                    )}

                    {inStoreCardType(row.method) && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
                        <select
                          value={row.cardBrandOption}
                          onChange={(event) =>
                            updatePayment(row.key, {
                              cardBrandOption: event.target.value,
                            })
                          }
                          aria-label="Bandeira do cartão"
                          className={`min-w-[140px] flex-1 text-xs ${PDV_SELECT_CLASS}`}
                        >
                          <option value={PDV_CARD_BRAND_NONE}>
                            Bandeira (opcional)
                          </option>
                          {PDV_CARD_BRAND_OPTIONS.map((brand) => (
                            <option key={brand} value={brand}>
                              {brand}
                            </option>
                          ))}
                          <option value={PDV_CARD_BRAND_OTHER}>Outra…</option>
                        </select>
                        {row.cardBrandOption === PDV_CARD_BRAND_OTHER && (
                          <input
                            type="text"
                            value={row.cardBrandCustom}
                            onChange={(event) =>
                              updatePayment(row.key, {
                                cardBrandCustom: event.target.value,
                              })
                            }
                            placeholder="Bandeira"
                            aria-label="Nome da bandeira"
                            className={`w-28 shrink-0 text-xs ${PDV_FIELD_SMALL_CLASS}`}
                          />
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                onClick={addPaymentRow}
                className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-slate-300 bg-white/60 px-3 py-2 text-xs font-semibold text-emerald-700 transition hover:border-emerald-400 hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40"
              >
                + outra forma de pagamento
              </button>
                    </>
                  ) : (
                    <PdvPartialPaymentPanel
                      total={partialTotal}
                      paid={partialPaid}
                      remaining={partialRemaining}
                      sale={
                        partialSale
                          ? {
                              orderNumber: partialSale.orderNumber,
                              senha: partialSale.senha,
                              payments: partialSale.payments,
                            }
                          : null
                      }
                      plan={partialPlan}
                      amountInput={partialAmountValue}
                      onAmountChange={setPartialAmountInput}
                      method={partialMethod}
                      onMethodChange={(method) => {
                        setPartialMethod(method);
                        if (!inStoreCardType(method)) {
                          setPartialCardBrandOption(PDV_CARD_BRAND_NONE);
                          setPartialCardBrandCustom("");
                        }
                      }}
                      cardBrandOption={partialCardBrandOption}
                      onCardBrandOptionChange={setPartialCardBrandOption}
                      cardBrandCustom={partialCardBrandCustom}
                      onCardBrandCustomChange={setPartialCardBrandCustom}
                      cashInput={partialCashInput}
                      onCashChange={setPartialCashInput}
                      onRegister={() => void handleRegisterPartialPayment()}
                      isSubmitting={isSubmitting}
                      isCartEmpty={lines.length === 0}
                      openSales={openPartials}
                      isLoadingOpenSales={isLoadingPartials}
                      openSalesError={partialsError}
                      migrationRequired={partialsMigrationRequired}
                      onResume={resumePartialSale}
                      onLeave={handleLeavePartialSale}
                      disabled={!selectedId}
                    />
                  )}
            </div>
            )}
            </div>

            {/* ---- Totais ---- */}
            <dl className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
              <div className="flex items-center justify-between gap-3 text-slate-600">
                <dt>Subtotal</dt>
                <dd className="font-medium tabular-nums text-slate-800">
                  {formatPdvCurrency(effectiveSubtotal)}
                </dd>
              </div>
              {effectiveDiscount > 0 && (
                <div className="flex items-center justify-between gap-3 text-emerald-700">
                  <dt>Desconto</dt>
                  <dd className="font-medium tabular-nums">
                    -{formatPdvCurrency(effectiveDiscount)}
                  </dd>
                </div>
              )}
              {effectiveDeliveryFee > 0 && (
                <div className="flex items-center justify-between gap-3 text-slate-600">
                  <dt>Taxa de entrega</dt>
                  <dd className="font-medium tabular-nums text-slate-800">
                    {formatPdvCurrency(effectiveDeliveryFee)}
                  </dd>
                </div>
              )}
              <div className="mt-1 flex items-center justify-between gap-3 border-t border-slate-200 pt-2 text-base font-bold text-slate-900">
                <dt>Total</dt>
                <dd className="tabular-nums">
                  {formatPdvCurrency(effectiveTotal)}
                </dd>
              </div>
              {paymentMode === "full" && planTotal > 0 && (
                <>
                  <div className="flex items-center justify-between gap-3 text-xs text-slate-500">
                    <dt>Recebido</dt>
                    <dd className="font-medium tabular-nums text-slate-700">
                      {formatPdvCurrency(enteredTotal)}
                    </dd>
                  </div>
                  {enteredTotal + 0.005 < planTotal ? (
                    <div className="flex items-center justify-between gap-3 rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs font-semibold text-rose-700">
                      <dt>Falta</dt>
                      <dd className="tabular-nums">
                        {formatPdvCurrency(missing)}
                      </dd>
                    </div>
                  ) : plan.change > 0 ? (
                    <>
                      <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-bold text-emerald-700">
                        <dt>Troco</dt>
                        <dd className="tabular-nums">
                          {formatPdvCurrency(plan.change)}
                        </dd>
                      </div>
                      {plan.changeFor && plan.changeFor > 0 && (
                        <div className="flex items-center justify-between gap-3 px-1 text-[11px] text-slate-500">
                          <dt>Troco para</dt>
                          <dd className="tabular-nums">
                            {formatPdvCurrency(plan.changeFor)}
                          </dd>
                        </div>
                      )}
                    </>
                  ) : null}
                </>
              )}
              {channel === "table" && payOnAccount && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-800">
                  Venda lançada na comanda: o pagamento entra no fechamento da
                  conta da mesa.
                </div>
              )}
            </dl>

            {/* ---- Observação ---- */}
            <fieldset
              disabled={isPartialLocked}
              className="min-w-0 space-y-2 rounded-xl border border-slate-200 bg-slate-50/60 p-3 disabled:opacity-70"
            >
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Observações
              </p>
              <textarea
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Observação da venda (opcional)"
                aria-label="Observação da venda"
                rows={2}
                className={`w-full resize-y ${PDV_FIELD_CLASS}`}
              />
              <label className="flex items-start gap-2 text-xs leading-snug text-slate-600">
                <input
                  type="checkbox"
                  checked={sendToKitchen}
                  onChange={(event) => setSendToKitchen(event.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-emerald-600"
                />
                <span>
                  Enviar para a cozinha{" "}
                  <span className="text-slate-500">
                    (desmarque p/ item pronto, ex.: bebida)
                  </span>
                </span>
              </label>
            </fieldset>

            {cash && !cash.register && !cash.migration_required && (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-snug text-amber-800">
                Caixa fechado: a venda é concluída, mas não entra na gaveta.
              </p>
            )}

            {paymentMode === "full" && plan.error && lines.length > 0 && (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs leading-snug text-amber-800">
                {plan.error}
              </p>
            )}

            {paymentMode === "full" && (
              <button
                type="button"
                onClick={() => void handleCheckout()}
                disabled={
                  isSubmitting || lines.length === 0 || hasPaymentShortfall
                }
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-base font-bold text-white shadow-sm transition hover:bg-emerald-700 hover:shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  className="h-5 w-5 shrink-0"
                >
                  <path d="m5 12 4 4L19 6" />
                </svg>
                <span className="text-center leading-tight tabular-nums">
                  {isSubmitting
                    ? "Finalizando…"
                    : `Finalizar venda · ${formatPdvCurrency(effectiveTotal)}`}
                </span>
              </button>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={resetSale}
                disabled={lines.length === 0 || isPartialLocked}
                className="rounded-md px-1.5 py-1 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50"
              >
                Limpar venda
              </button>
              <label className="flex items-center gap-1.5 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={autoPrint}
                  onChange={(event) => setAutoPrint(event.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 accent-emerald-600"
                />
                Imprimir ao finalizar
              </label>
            </div>

            {lastSale && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
                <p className="font-semibold">
                  Última venda
                  {lastSale.senha ? ` · senha ${lastSale.senha}` : ""}
                </p>
                <p className="mt-1 tabular-nums">
                  Pedido {lastSale.orderNumber} ·{" "}
                  {formatPdvCurrency(lastSale.total)}
                  {lastSale.change > 0
                    ? ` · troco ${formatPdvCurrency(lastSale.change)}`
                    : ""}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePrintLastSale()}
                    disabled={isPrintingSale}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1.5 font-semibold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isPrintingSale ? "Enviando…" : "Imprimir cupom"}
                  </button>
                  <label className="flex items-center gap-1">
                    Bobina
                    <select
                      value={printWidth}
                      onChange={(event) =>
                        setPrintWidth(event.target.value === "58" ? "58" : "80")
                      }
                      className="rounded-lg border border-emerald-300 bg-white px-1.5 py-1 text-xs"
                    >
                      <option value="58">58 mm</option>
                      <option value="80">80 mm</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => setLastSale(null)}
                    className="rounded-md px-1.5 py-1 text-emerald-800 transition hover:bg-emerald-100 hover:underline"
                  >
                    Ocultar
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {configuring && menu && (
        <InStoreProductModal
          product={configuring}
          products={products}
          addonGroups={menu.addonGroups}
          addons={menu.addons}
          showHalfAndHalf={businessProfile.showHalfAndHalf}
          onConfirm={handleAddLine}
          onClose={() => setConfiguring(null)}
        />
      )}

      {isHistoryOpen && selectedId && (
        <PdvCashHistory
          establishmentId={selectedId}
          onClose={() => setIsHistoryOpen(false)}
        />
      )}

      {isTablesOpen && selectedId && (
        <PdvOpenTablesModal
          establishmentId={selectedId}
          establishmentName={establishmentName}
          onClose={() => {
            setIsTablesOpen(false);
            void fetchTables();
          }}
          onClosed={(message) => {
            setFeedback(message);
            setSubmitError(null);
            void fetchCash();
            void fetchTables();
          }}
        />
      )}

      {lastSale && (
        <PdvReceiptPortal
          data={lastSale}
          establishmentName={establishmentName}
          printWidth={printWidth}
        />
      )}
    </div>
  );
}
