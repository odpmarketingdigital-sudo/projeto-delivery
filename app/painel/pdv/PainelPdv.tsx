"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import {
  InStoreProductModal,
  type InStoreOrderLine,
} from "@/app/painel/mesas/InStoreProductModal";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import {
  IN_STORE_PAYMENT_OPTIONS,
  inStoreCardType,
  normalizeInStorePaymentMethod,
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
  PdvCheckoutResult,
  RestaurantTable,
} from "@/lib/types";
import { PdvCashHistory } from "./PdvCashHistory";
import { PdvCashPanel, type PdvCashAction } from "./PdvCashPanel";
import { PdvOpenTablesModal } from "./PdvOpenTables";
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
 *  - `POST /api/pdv/checkout` remonta os itens pelo banco
 *    (`lib/inStoreOrderItems`), recalcula desconto e pagamentos
 *    (`lib/pdv`) e devolve `PdvCheckoutResult` — o total exibido aqui é só
 *    pré-visualização (as mesmas funções puras de `lib/pdv`, então bate);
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

/** Teto de quantidade por linha (mesmo limite aceito pela API). */
const MAX_LINE_QUANTITY = 99;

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

  /** Carrega as mesas da loja (só quando o canal Mesa é escolhido). */
  const fetchTables = useCallback(async () => {
    if (!selectedId) return;
    setIsLoadingTables(true);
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
      setTables(data.tables ?? []);
      setTablesError(null);
    } catch (err) {
      setTables([]);
      setTablesError(err instanceof Error ? err.message : "Erro inesperado.");
    } finally {
      setIsLoadingTables(false);
    }
  }, [selectedId]);

  useEffect(() => {
    if (channel !== "table" || !selectedId) return;
    let active = true;
    (async () => {
      if (active) await fetchTables();
    })();
    return () => {
      active = false;
    };
  }, [channel, selectedId, fetchTables]);

  /** Nome da loja para o cabeçalho do cupom. */
  const establishmentName = useMemo(
    () => establishments.find((est) => est.id === selectedId)?.name ?? "",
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

  /** Produtos disponíveis para venda com busca + filtro de categoria. */
  const visibleProducts = useMemo(() => {
    const term = search.trim().toLowerCase();
    return products.filter((product) => {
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
      if (!term) return true;
      return (
        product.name.toLowerCase().includes(term) ||
        (product.description ?? "").toLowerCase().includes(term)
      );
    });
  }, [products, search, categoryFilter]);

  // ---- Totais (pré-visualização com as mesmas funções do servidor) -------
  const subtotal = useMemo(
    () =>
      roundCurrency(
        lines.reduce(
          (sum, line) => sum + roundCurrency(lineUnitPrice(line) * line.quantity),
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

  // ---- Ações do carrinho -------------------------------------------------
  const handleAddLine = useCallback((line: InStoreOrderLine) => {
    setLines((prev) => [
      ...prev,
      { ...line, key: createLineKey(line.productId) },
    ]);
    setConfiguring(null);
    setSubmitError(null);
  }, []);

  const changeQuantity = useCallback((key: string, delta: number) => {
    setLines((prev) =>
      prev.flatMap((line) => {
        if (line.key !== key) return [line];
        const quantity = line.quantity + delta;
        if (quantity <= 0) return [];
        return [{ ...line, quantity: Math.min(MAX_LINE_QUANTITY, quantity) }];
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
      const receiptLines: PdvReceiptLine[] = lines.map((line) => ({
        name: line.name,
        quantity: line.quantity,
        unitPrice: lineUnitPrice(line),
        addons: line.addons.map((addon) => ({
          name: addon.name,
          price: Number(addon.price) || 0,
        })),
        halfHalfLabel:
          line.halfHalfFlavorIds.length === 2 ? line.halfHalfLabel : null,
        notes: line.notes.trim() ? line.notes.trim() : null,
      }));

      setLastSale({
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

      setFeedback(
        `${result.senha ? `Senha ${result.senha} · ` : ""}Venda ${
          result.order_number
        } finalizada em ${formatPdvCurrency(result.total)}${
          result.change > 0
            ? ` · troco ${formatPdvCurrency(result.change)}`
            : ""
        }${result.cash_warning ? ` · ${result.cash_warning}` : ""}`
      );

      resetSale();
      void fetchCash();

      // Impressão automática: espera o portal do cupom montar.
      if (autoPrint) {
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
    autoPrint,
  ]);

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
              carrinho no cardápio, divida o recebimento entre as formas de
              pagamento (com bandeira do cartão), calcule o troco e imprima o
              cupom não fiscal na térmica.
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
              onClick={() => setIsTablesOpen(true)}
              disabled={!selectedId}
              className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Mesas em aberto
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
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Cardápio</h2>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar item…"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-slate-500 sm:w-64"
              />
            </div>

            {categoryChips.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setCategoryFilter("all")}
                  className={`rounded-full px-2.5 py-1 text-xs font-semibold transition ${
                    categoryFilter === "all"
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  Todos
                </button>
                {categoryChips.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setCategoryFilter(chip.id)}
                    className={`rounded-full px-2.5 py-1 text-xs font-semibold transition ${
                      categoryFilter === chip.id
                        ? "bg-slate-900 text-white"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                    }`}
                  >
                    {chip.name}
                  </button>
                ))}
              </div>
            )}

            {menuError ? (
              <p className="mt-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
                {menuError}
              </p>
            ) : isLoadingMenu ? (
              <p className="mt-3 text-sm text-slate-500">Carregando cardápio…</p>
            ) : visibleProducts.length === 0 ? (
              <p className="mt-3 rounded-xl bg-slate-50 p-4 text-center text-sm text-slate-500">
                Nenhum item disponível para os filtros escolhidos.
              </p>
            ) : (
              <ul className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {visibleProducts.map((product) => (
                  <li key={product.id}>
                    <button
                      type="button"
                      onClick={() => setConfiguring(product)}
                      className="flex h-full w-full flex-col justify-between gap-1 rounded-xl border border-slate-200 p-2.5 text-left transition hover:border-emerald-400 hover:bg-emerald-50"
                    >
                      <span className="line-clamp-2 text-sm font-semibold text-slate-900">
                        {product.name}
                      </span>
                      <span className="text-xs font-bold text-emerald-700">
                        {formatPdvCurrency(Number(product.price) || 0)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <header className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                Venda atual
              </h2>
              <span className="text-xs text-slate-500">
                {lines.length} item(ns)
              </span>
            </header>

            {lines.length === 0 ? (
              <p className="rounded-xl bg-slate-50 p-4 text-center text-sm text-slate-500">
                Toque em um item do cardápio para começar a venda.
              </p>
            ) : (
              <ul className="space-y-2">
                {lines.map((line) => (
                  <li
                    key={line.key}
                    className="rounded-xl border border-slate-200 p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-900">
                          {line.name}
                        </p>
                        {line.halfHalfFlavorIds.length === 2 && (
                          <p className="text-[11px] text-slate-500">
                            {line.halfHalfLabel}
                          </p>
                        )}
                        {line.addons.length > 0 && (
                          <p className="text-[11px] text-slate-500">
                            {line.addons.map((addon) => addon.name).join(", ")}
                          </p>
                        )}
                        {line.notes.trim() && (
                          <p className="text-[11px] text-amber-700">
                            Obs: {line.notes}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => changeQuantity(line.key, -1)}
                          aria-label={`Diminuir ${line.name}`}
                          className="h-7 w-7 rounded-lg border border-slate-300 text-sm font-bold text-slate-700 transition hover:bg-slate-100"
                        >
                          −
                        </button>
                        <span className="w-6 text-center text-sm font-semibold text-slate-900">
                          {line.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => changeQuantity(line.key, 1)}
                          aria-label={`Aumentar ${line.name}`}
                          className="h-7 w-7 rounded-lg border border-slate-300 text-sm font-bold text-slate-700 transition hover:bg-slate-100"
                        >
                          +
                        </button>
                      </div>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs">
                      <span className="text-slate-500">
                        {formatPdvCurrency(lineUnitPrice(line))} un.
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900">
                          {formatPdvCurrency(
                            lineUnitPrice(line) * line.quantity
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => removeLine(line.key)}
                          className="text-rose-600 hover:underline"
                        >
                          remover
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {/* ---- Canal de atendimento ---- */}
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
                      className={`rounded-xl border px-2 py-2 text-xs font-semibold transition ${
                        active
                          ? "border-emerald-500 bg-emerald-50 text-emerald-800"
                          : "border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              {channelOption && (
                <p className="mt-1 text-[11px] text-slate-500">
                  {channelOption.description}
                </p>
              )}
            </div>

            {/* ---- Cliente / endereço / mesa ---- */}
            <div className="space-y-2">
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
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
              />

              {requiresAddress && (
                <>
                  <input
                    type="tel"
                    value={customerPhone}
                    onChange={(event) => setCustomerPhone(event.target.value)}
                    placeholder="Telefone do cliente (obrigatório)"
                    aria-label="Telefone do cliente"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
                  />
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={address.street ?? ""}
                      onChange={(event) =>
                        updateAddress({ street: event.target.value })
                      }
                      placeholder="Rua (obrigatório)"
                      aria-label="Rua"
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
                    />
                    <input
                      type="text"
                      value={address.number ?? ""}
                      onChange={(event) =>
                        updateAddress({ number: event.target.value })
                      }
                      placeholder="Nº"
                      aria-label="Número"
                      className="w-16 rounded-lg border border-slate-300 px-2 py-2 text-sm outline-none focus:border-slate-500"
                    />
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={address.neighborhood ?? ""}
                      onChange={(event) =>
                        updateAddress({ neighborhood: event.target.value })
                      }
                      placeholder="Bairro (obrigatório)"
                      aria-label="Bairro"
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
                    />
                    <input
                      type="text"
                      value={address.complement ?? ""}
                      onChange={(event) =>
                        updateAddress({ complement: event.target.value })
                      }
                      placeholder="Compl."
                      aria-label="Complemento"
                      className="w-24 rounded-lg border border-slate-300 px-2 py-2 text-sm outline-none focus:border-slate-500"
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
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
                  />
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={address.city ?? ""}
                      onChange={(event) =>
                        updateAddress({ city: event.target.value })
                      }
                      placeholder="Cidade"
                      aria-label="Cidade"
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
                    />
                    <input
                      type="text"
                      value={address.state ?? ""}
                      onChange={(event) =>
                        updateAddress({ state: event.target.value })
                      }
                      placeholder="UF"
                      aria-label="UF"
                      className="w-14 rounded-lg border border-slate-300 px-2 py-2 text-sm uppercase outline-none focus:border-slate-500"
                    />
                    <input
                      type="text"
                      value={address.zip_code ?? ""}
                      onChange={(event) =>
                        updateAddress({ zip_code: event.target.value })
                      }
                      placeholder="CEP"
                      aria-label="CEP"
                      className="w-24 rounded-lg border border-slate-300 px-2 py-2 text-sm outline-none focus:border-slate-500"
                    />
                  </div>
                  <div className="flex items-center gap-2">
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
                      className="w-36 rounded-lg border border-slate-300 px-3 py-2 text-right text-sm outline-none focus:border-slate-500"
                    />
                  </div>
                  {isPdvAddressComplete(address) ? (
                    <p className="rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600">
                      {formatPdvAddress(address)}
                    </p>
                  ) : (
                    <p className="rounded-lg bg-amber-50 p-2 text-[11px] text-amber-800">
                      Informe rua, número e bairro para entregar.
                    </p>
                  )}
                </>
              )}

              {channel === "table" && (
                <>
                  <select
                    value={tableId}
                    onChange={(event) => setTableId(event.target.value)}
                    aria-label="Mesa da venda"
                    className="w-full rounded-lg border border-slate-300 px-2 py-2 text-sm text-slate-700 outline-none focus:border-slate-500"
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
                  <label className="flex items-center gap-2 text-xs text-slate-600">
                    <input
                      type="checkbox"
                      checked={payOnAccount}
                      onChange={(event) => setPayOnAccount(event.target.checked)}
                      className="h-4 w-4 rounded border-slate-300"
                    />
                    Lançar na comanda (pagar no fechamento da conta)
                  </label>
                </>
              )}
            </div>

            {/* ---- Desconto ---- */}
            <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2">
              <select
                value={discountType}
                onChange={(event) =>
                  setDiscountType(
                    event.target.value === "percent" ? "percent" : "value"
                  )
                }
                aria-label="Tipo de desconto"
                className="rounded-lg border border-slate-300 px-2 py-2 text-sm text-slate-700 outline-none focus:border-slate-500"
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
                  discountType === "percent" ? "Desconto (%)" : "Desconto (R$)"
                }
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
              />
            </div>

            {/* ---- Pagamento (a comanda da mesa pode ficar para o fechamento) ---- */}
            {showPayments && (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Pagamento
              </p>
              <ul className="space-y-2">
                {payments.map((row) => (
                  <li
                    key={row.key}
                    className="rounded-xl border border-slate-200 p-1.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <select
                        value={row.method}
                        onChange={(event) =>
                          changePaymentMethod(
                            row.key,
                            normalizeInStorePaymentMethod(event.target.value)
                          )
                        }
                        aria-label="Forma de pagamento"
                        className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-2 text-sm text-slate-700 outline-none focus:border-slate-500"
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
                        className="w-24 rounded-lg border border-slate-300 px-2 py-2 text-right text-sm font-semibold outline-none focus:border-slate-500"
                      />
                      <button
                        type="button"
                        onClick={() => fillRemaining(row.key)}
                        title="Preencher com o que falta"
                        className="h-9 w-9 rounded-lg border border-slate-300 text-sm font-bold text-slate-600 transition hover:bg-slate-100"
                      >
                        =
                      </button>
                      {payments.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removePaymentRow(row.key)}
                          aria-label="Remover forma de pagamento"
                          className="text-lg text-rose-600 transition hover:text-rose-700"
                        >
                          ×
                        </button>
                      )}
                    </div>

                    {row.method === "dinheiro" && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        <span className="text-[11px] text-slate-500">
                          Recebido:
                        </span>
                        {PDV_CASH_QUICK_AMOUNTS.map((amount) => (
                          <button
                            key={amount}
                            type="button"
                            onClick={() => applyQuickCash(row.key, amount)}
                            title={`Cliente entregou R$ ${amount},00`}
                            className="rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600 transition hover:bg-slate-100"
                          >
                            R$ {amount}
                          </button>
                        ))}
                      </div>
                    )}

                    {inStoreCardType(row.method) && (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <select
                          value={row.cardBrandOption}
                          onChange={(event) =>
                            updatePayment(row.key, {
                              cardBrandOption: event.target.value,
                            })
                          }
                          aria-label="Bandeira do cartão"
                          className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1.5 text-xs text-slate-700 outline-none focus:border-slate-500"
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
                            className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-xs outline-none focus:border-slate-500"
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
                className="mt-2 text-xs font-semibold text-emerald-700 hover:underline"
              >
                + outra forma de pagamento
              </button>
            </div>
            )}

            {/* ---- Totais ---- */}
            <dl className="space-y-1 rounded-xl bg-slate-50 p-3 text-sm">
              <div className="flex justify-between text-slate-600">
                <dt>Subtotal</dt>
                <dd>{formatPdvCurrency(subtotal)}</dd>
              </div>
              {discount > 0 && (
                <div className="flex justify-between text-emerald-700">
                  <dt>Desconto</dt>
                  <dd>-{formatPdvCurrency(discount)}</dd>
                </div>
              )}
              {deliveryFee > 0 && (
                <div className="flex justify-between text-slate-600">
                  <dt>Taxa de entrega</dt>
                  <dd>{formatPdvCurrency(deliveryFee)}</dd>
                </div>
              )}
              <div className="flex justify-between border-t border-slate-200 pt-1 text-base font-bold text-slate-900">
                <dt>Total</dt>
                <dd>{formatPdvCurrency(total)}</dd>
              </div>
              {planTotal > 0 && (
                <>
                  <div className="flex justify-between text-xs text-slate-500">
                    <dt>Recebido</dt>
                    <dd>{formatPdvCurrency(enteredTotal)}</dd>
                  </div>
                  {enteredTotal + 0.005 < planTotal ? (
                    <div className="flex justify-between text-xs font-semibold text-rose-700">
                      <dt>Falta</dt>
                      <dd>{formatPdvCurrency(missing)}</dd>
                    </div>
                  ) : plan.change > 0 ? (
                    <>
                      <div className="flex justify-between text-xs font-bold text-emerald-700">
                        <dt>Troco</dt>
                        <dd>{formatPdvCurrency(plan.change)}</dd>
                      </div>
                      {plan.changeFor && plan.changeFor > 0 && (
                        <div className="flex justify-between text-[11px] text-slate-500">
                          <dt>Troco para</dt>
                          <dd>{formatPdvCurrency(plan.changeFor)}</dd>
                        </div>
                      )}
                    </>
                  ) : null}
                </>
              )}
              {channel === "table" && payOnAccount && (
                <p className="pt-1 text-[11px] text-amber-700">
                  Venda lançada na comanda: o pagamento entra no fechamento da
                  conta da mesa.
                </p>
              )}
            </dl>

            {/* ---- Observação ---- */}
            <textarea
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Observação da venda (opcional)"
              aria-label="Observação da venda"
              rows={2}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-500"
            />
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={sendToKitchen}
                onChange={(event) => setSendToKitchen(event.target.checked)}
                className="h-4 w-4 rounded border-slate-300"
              />
              Enviar para a cozinha (desmarque p/ item pronto, ex.: bebida)
            </label>

            {cash && !cash.register && !cash.migration_required && (
              <p className="rounded-xl border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800">
                Caixa fechado: a venda é concluída, mas não entra na gaveta.
              </p>
            )}

            {plan.error && lines.length > 0 && (
              <p className="rounded-xl bg-amber-50 p-2 text-xs text-amber-800">
                {plan.error}
              </p>
            )}

            <button
              type="button"
              onClick={() => void handleCheckout()}
              disabled={isSubmitting || lines.length === 0 || hasPaymentShortfall}
              className="rounded-xl bg-emerald-600 px-4 py-3 text-base font-bold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSubmitting
                ? "Finalizando…"
                : `Finalizar venda · ${formatPdvCurrency(total)}`}
            </button>

            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={resetSale}
                disabled={lines.length === 0}
                className="text-xs text-slate-500 transition hover:text-slate-800 hover:underline disabled:opacity-50"
              >
                Limpar venda
              </button>
              <label className="flex items-center gap-1.5 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={autoPrint}
                  onChange={(event) => setAutoPrint(event.target.checked)}
                  className="h-4 w-4 rounded border-slate-300"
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
                <p className="mt-0.5">
                  Pedido {lastSale.orderNumber} ·{" "}
                  {formatPdvCurrency(lastSale.total)}
                  {lastSale.change > 0
                    ? ` · troco ${formatPdvCurrency(lastSale.change)}`
                    : ""}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white transition hover:bg-emerald-700"
                  >
                    Imprimir cupom
                  </button>
                  <label className="flex items-center gap-1">
                    Bobina
                    <select
                      value={printWidth}
                      onChange={(event) =>
                        setPrintWidth(event.target.value === "58" ? "58" : "80")
                      }
                      className="rounded border border-emerald-300 bg-white px-1 py-0.5 text-xs"
                    >
                      <option value="58">58 mm</option>
                      <option value="80">80 mm</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => setLastSale(null)}
                    className="text-emerald-800 hover:underline"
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
          onClose={() => setIsTablesOpen(false)}
          onClosed={(message) => {
            setFeedback(message);
            setSubmitError(null);
            void fetchCash();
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
