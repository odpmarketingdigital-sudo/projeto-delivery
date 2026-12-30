import { createAdminClient } from "@/lib/supabase/server";
import {
  buildEscPosReceipt,
  type EscPosItem,
  type EscPosReceiptData,
  type EscPosPaperWidth,
} from "@/lib/escpos";
import {
  findPrintStation,
  normalizePrintSettings,
  PRINT_MODE_LABELS,
  printStationTargetLabel,
  type PrintSettings,
  type PrintStation,
} from "@/lib/printSettings";
import { normalizeOrderStatus, type OrderStatus } from "@/lib/types";
import {
  orderChannelMeta,
  orderServiceChannel,
  orderStatusLabelForChannel,
} from "@/lib/orderStatus";
import { paymentMethodLabel } from "@/lib/paymentLabels";
import { returnInstructionLines } from "@/lib/returnFee";
import { pdvServiceChannelLabel } from "@/lib/pdv";
import { STORE_TIME_ZONE } from "@/lib/openingHours";
import {
  lineTotalOf,
  normalizeProductUnit,
  normalizeQuantity,
} from "@/lib/units";

/**
 * Fila de impressão ESC/POS (`public.print_jobs`).
 *
 * Módulo **server-only**: monta o cupom/ficha a partir da linha de `orders`,
 * gera os bytes com `lib/escpos` (CP858 + comandos ESC/POS), grava o job em
 * base64/estruturado e devolve o resultado para a UI decidir se usa o agente
 * local ou o fallback do navegador (`window.print()`).
 *
 * Toda operação é best-effort em relação à migração: se `print_jobs` ou
 * `establishments.print_settings` ainda não existirem, a função devolve
 * `queued: 0` + aviso, sem derrubar vendas, pedidos ou mudanças de status.
 */

type PrintAdminClient = ReturnType<typeof createAdminClient>;

export const PRINT_JOBS_MIGRATION_MESSAGE =
  "A fila de impressão ainda não existe no banco. Execute a migração 20261214000001_create_print_jobs.sql no SQL Editor do Supabase.";

export const PRINT_SETTINGS_MIGRATION_MESSAGE =
  "A configuração de impressão ainda não existe no banco (coluna establishments.print_settings). Execute a migração 20261214000001_create_print_jobs.sql no SQL Editor do Supabase.";

export type PrintJobType = "order" | "kitchen" | "test";
export type PrintJobStatus = "pending" | "printed" | "error";

/** Resumo de um job (sem o base64) devolvido às rotas/UI. */
export interface PrintJobSummary {
  id: string;
  order_id: string | null;
  station_key: string;
  mode: string;
  printer_host: string | null;
  printer_port: number;
  paper_width: number;
  job_type: string;
  status: PrintJobStatus;
  error_message: string | null;
  created_at: string;
  printed_at: string | null;
}

/** Contexto opcional vindo do PDV/checkout (senha, pagamentos divididos etc.). */
export interface PrintOrderContext {
  senha?: string | null;
  service_channel?: string | null;
  payments?: Array<{
    method: string;
    amount: number;
    card_type?: string | null;
    card_brand?: string | null;
  }>;
  received?: number | null;
  change?: number | null;
  delivery_address?: string | null;
  cash_warning?: string | null;
}

/** Resultado de uma tentativa de enfileirar impressão. */
export interface EnqueuePrintOutcome {
  queued: number;
  jobs: PrintJobSummary[];
  /** `true` quando nenhum job ESC/POS foi criado (usar fallback navegador). */
  fallback: boolean;
  warning: string | null;
  notFound?: boolean;
}

interface PrintOrderRow {
  id: string;
  establishment_id?: string | null;
  created_at?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_address?: unknown;
  items?: unknown;
  subtotal?: unknown;
  delivery_fee?: unknown;
  discount_amount?: unknown;
  total?: unknown;
  payment_method?: string | null;
  meal_voucher?: string | null;
  card_type?: string | null;
  card_brand?: string | null;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001): valor já
   * somado em `total` + o que o entregador precisa devolver à loja. Ausentes em
   * bases legadas/pedidos antigos.
   */
  return_fee_amount?: unknown;
  requires_pos_terminal?: unknown;
  requires_cash_return?: unknown;
  cash_return_reason?: unknown;
  change_for?: unknown;
  notes?: string | null;
  status?: string | null;
  delivery_type?: string | null;
  service_channel?: string | null;
  table_id?: string | null;
  table_label?: string | null;
  cancellation_reason?: string | null;
}

function readObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown, maxLength = 300): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function readNumber(value: unknown, fallback = 0): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim().replace(",", "."))
        : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isMissingSchemaError(message: string): boolean {
  return /does not exist|could not find|schema cache/i.test(message);
}

export function isMissingPrintSchemaError(error: {
  message?: string | null;
} | null): boolean {
  const message = error?.message ?? "";
  return (
    /print_jobs|print_settings/i.test(message) && isMissingSchemaError(message)
  );
}

export function normalizePrintOrderContext(value: unknown): PrintOrderContext {
  const row = readObject(value);
  if (!row) return {};
  const rawPayments = Array.isArray(row.payments) ? row.payments : [];
  const payments = rawPayments
    .map((entry) => {
      const payment = readObject(entry);
      if (!payment) return null;
      const method = readString(payment.method, 40);
      const amount = readNumber(payment.amount, 0);
      if (!method || amount <= 0) return null;
      return {
        method,
        amount,
        card_type: readString(payment.card_type, 20) || null,
        card_brand: readString(payment.card_brand, 40) || null,
      };
    })
    .filter(
      (
        entry
      ): entry is {
        method: string;
        amount: number;
        card_type: string | null;
        card_brand: string | null;
      } => entry !== null
    );

  const toOptionalNumber = (raw: unknown): number | null => {
    if (raw == null || raw === "") return null;
    const parsed = readNumber(raw, NaN);
    return Number.isFinite(parsed) ? parsed : null;
  };

  return {
    senha: readString(row.senha, 20) || null,
    service_channel: readString(row.service_channel, 20) || null,
    payments,
    received: toOptionalNumber(row.received),
    change: toOptionalNumber(row.change),
    delivery_address: readString(row.delivery_address, 300) || null,
    cash_warning: readString(row.cash_warning, 240) || null,
  };
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: STORE_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function addressText(raw: unknown): string {
  const row = readObject(raw);
  if (!row) return "";
  const streetLine = [readString(row.street, 160), readString(row.number, 20)]
    .filter(Boolean)
    .join(", ");
  const line = [
    streetLine,
    readString(row.neighborhood, 80),
    readString(row.complement, 80),
    readString(row.city, 80),
    readString(row.state, 40),
  ]
    .filter(Boolean)
    .join(" · ");
  const reference = readString(row.reference, 160);
  return reference ? `${line} (Ref.: ${reference})` : line;
}

function mapOrderItems(raw: unknown, showPrices: boolean): EscPosItem[] {
  if (!Array.isArray(raw)) return [];
  const items: EscPosItem[] = [];
  for (const entry of raw) {
    const item = readObject(entry);
    if (!item) continue;
    const name = readString(item.name, 120);
    if (!name) continue;
    // Unidade gravada no pedido (`un` nos pedidos anteriores à migração): a
    // quantidade é decimal em peso/volume e inteira em `un`.
    const unitType = normalizeProductUnit(item.unit_type);
    const quantity = normalizeQuantity(item.quantity, unitType) ?? 1;
    const unitPrice = Math.max(0, readNumber(item.unit_price, 0));
    const lineTotal = Math.max(
      0,
      readNumber(item.line_total, lineTotalOf(unitPrice, quantity))
    );
    const rawAddons = Array.isArray(item.addons) ? item.addons : [];
    const addons = rawAddons
      .map((addonRaw) => {
        const addon = readObject(addonRaw);
        if (!addon) return null;
        const addonName = readString(addon.name, 100);
        if (!addonName) return null;
        return {
          name: addonName,
          price: Math.max(0, readNumber(addon.price, 0)),
        };
      })
      .filter(
        (addon): addon is { name: string; price: number } => addon !== null
      );
    const halfHalf = readObject(item.half_half);
    const flavors = Array.isArray(halfHalf?.flavors) ? halfHalf.flavors : [];
    const flavorNames = flavors
      .map((flavorRaw) => {
        const flavor = readObject(flavorRaw);
        return flavor ? readString(flavor.name, 80) : "";
      })
      .filter(Boolean);
    const halfHalfLabel =
      flavorNames.length > 0 && !/meio\s/i.test(name)
        ? flavorNames.map((flavorName) => `Meio ${flavorName}`).join(" / ")
        : null;
    items.push({
      name,
      quantity,
      unitType,
      unitPrice,
      lineTotal,
      addons,
      halfHalfLabel,
      notes: readString(item.notes, 240) || null,
      showPrice: showPrices,
    });
  }
  return items;
}

function computeDiscount(order: PrintOrderRow): number {
  const explicit = readNumber(order.discount_amount, 0);
  if (explicit > 0) return explicit;
  const subtotal = readNumber(order.subtotal, 0);
  const deliveryFee = readNumber(order.delivery_fee, 0);
  // A taxa de retorno (migração 20261226000001) também entra no total: sem ela
  // a taxa apareceria impressa como se fosse desconto.
  const returnFee = Math.max(0, readNumber(order.return_fee_amount, 0));
  const total = readNumber(order.total, 0);
  return Math.max(
    0,
    Number((subtotal + deliveryFee + returnFee - total).toFixed(2))
  );
}

function buildOrderReceiptData(
  order: PrintOrderRow,
  options: {
    establishmentName: string;
    jobType: "order" | "kitchen";
    context?: PrintOrderContext;
  }
): EscPosReceiptData {
  const context = options.context ?? {};
  const rawAddress = readObject(order.customer_address);
  const channelFields = {
    service_channel: order.service_channel ?? null,
    table_id: order.table_id ?? null,
    table_label: order.table_label ?? null,
    delivery_type: order.delivery_type ?? null,
    customer_address: rawAddress
      ? {
          street: readString(rawAddress.street, 160) || null,
          number: readString(rawAddress.number, 20) || null,
          neighborhood: readString(rawAddress.neighborhood, 80) || null,
        }
      : null,
  };
  const channel = orderServiceChannel(channelFields);
  const channelMeta = orderChannelMeta(channelFields);
  const status: OrderStatus = normalizeOrderStatus(order.status) ?? "pendente";
  const statusLabel = orderStatusLabelForChannel(status, channel);
  const shortNumber = `#${order.id.slice(0, 8)}`;
  const tableLabel = readString(order.table_label, 80);
  const customerName = readString(order.customer_name, 120);
  const customerPhone = readString(order.customer_phone, 40);
  const address = context.delivery_address || addressText(order.customer_address);
  const notes = readString(order.notes, 500) || null;
  const kitchen = options.jobType === "kitchen";

  const channelRaw =
    context.service_channel || order.service_channel || channel;
  // A ficha de produção nunca leva rótulo de cupom: no PDV o contexto traz o
  // canal (`service_channel`) e o cupom do CLIENTE usa "PDV <CANAL> · CUPOM NÃO
  // FISCAL"; na COZINHA o subtítulo é sempre "PRODUÇÃO" (o canal aparece em
  // `Tipo:` nas linhas de meta).
  const subtitle = kitchen
    ? "PRODUÇÃO"
    : context.service_channel
      ? `PDV ${pdvServiceChannelLabel(channelRaw).toUpperCase()} · CUPOM NÃO FISCAL`
      : "CUPOM NÃO FISCAL";

  const metaLines = kitchen
    ? [
        `Pedido: ${shortNumber}`,
        `Recebido: ${formatDateTime(order.created_at)}`,
        `Tipo: ${channelMeta.originLabel}`,
        `Status: ${statusLabel}`,
        ...(tableLabel ? [`Mesa: ${tableLabel}`] : []),
      ]
    : [
        `Pedido: ${shortNumber}`,
        `Emitido: ${formatDateTime(order.created_at)}`,
        `Status: ${statusLabel}`,
        `Tipo: ${channelMeta.originLabel}`,
        ...(tableLabel ? [`Mesa: ${tableLabel}`] : []),
        ...(context.senha ? [`Senha: ${context.senha}`] : []),
      ];

  const customerLines: string[] = [];
  if (customerName) customerLines.push(`Cliente: ${customerName}`);
  if (customerPhone) customerLines.push(`Tel: ${customerPhone}`);
  if (address) customerLines.push(`End: ${address}`);

  if (kitchen) {
    return {
      establishmentName: options.establishmentName,
      title: "FICHA DE COZINHA",
      subtitle,
      highlight: tableLabel ? `${shortNumber} · ${tableLabel}` : shortNumber,
      metaLines,
      customerLines: customerLines.slice(0, 1),
      notes,
      items: mapOrderItems(order.items, false),
      totals: null,
      payments: [],
      footerLines: ["Produção · conferir adicionais e observações."],
    };
  }

  const subtotal = readNumber(order.subtotal, 0);
  const deliveryFee = readNumber(order.delivery_fee, 0);
  const total = readNumber(order.total, 0);
  const discount = computeDiscount(order);
  // Taxa de retorno no pagamento na entrega (migração 20261226000001).
  const returnFee = Math.max(0, readNumber(order.return_fee_amount, 0));
  const returnLines = returnInstructionLines({
    requiresPosTerminal: order.requires_pos_terminal === true,
    requiresCashReturn: order.requires_cash_return === true,
    changeFor: readNumber(order.change_for, 0),
  });
  const contextPayments = context.payments ?? [];
  const payments = contextPayments.length
    ? contextPayments.map((payment) => ({
        label:
          paymentMethodLabel(
            payment.method,
            null,
            payment.card_brand ?? null,
            payment.card_type ?? null
          ) || payment.method,
        amount: payment.amount,
      }))
    : [];
  const primaryPayment =
    paymentMethodLabel(
      order.payment_method,
      order.meal_voucher,
      order.card_brand,
      order.card_type
    ) || "—";

  const extraLines: string[] = [];
  if (payments.length === 0) extraLines.push(`Pagamento: ${primaryPayment}`);
  if (context.cash_warning) extraLines.push(context.cash_warning);
  // O que precisa voltar para a loja: "Retornar maquininha" / "Retornar
  // dinheiro" (com o troco, quando houver).
  for (const line of returnLines) extraLines.push(`>> ${line}`);
  if (order.cancellation_reason) {
    extraLines.push(`Cancelado: ${readString(order.cancellation_reason, 300)}`);
  }

  const changeFor = readNumber(order.change_for, 0);
  return {
    establishmentName: options.establishmentName,
    title: "CUPOM NÃO FISCAL",
    subtitle,
    highlight: context.senha ? `SENHA ${context.senha}` : shortNumber,
    metaLines,
    customerLines,
    notes,
    items: mapOrderItems(order.items, true),
    totals: {
      subtotal: subtotal || Math.max(0, total - deliveryFee - returnFee + discount),
      deliveryFee,
      returnFee,
      discount,
      total,
    },
    payments,
    changeFor: changeFor > 0 ? changeFor : null,
    received: context.received ?? null,
    change: context.change ?? null,
    extraLines,
    footerLines: [
      "Obrigado pela preferência!",
      "Documento sem valor fiscal (não é NFC-e/CF-e).",
    ],
  };
}

export function buildTestReceiptData(options: {
  establishmentName: string;
  station: PrintStation;
  settings: PrintSettings;
}): EscPosReceiptData {
  const { station, settings } = options;
  const now = new Date().toLocaleString("pt-BR", {
    timeZone: STORE_TIME_ZONE,
  });
  return {
    establishmentName: options.establishmentName,
    title: "TESTE DE IMPRESSÃO ESC/POS",
    subtitle: "FILA PRINT_JOBS · AGENTE LOCAL",
    highlight: "TESTE OK",
    metaLines: [
      `Setor: ${station.label}`,
      `Chave: ${station.key}`,
      `Modo: ${PRINT_MODE_LABELS[station.mode]}`,
      `Destino: ${printStationTargetLabel(station)}`,
      `Bobina: ${settings.paper_width} mm`,
      "Codificação: CP858",
      `Emitido: ${now}`,
    ],
    items: [
      {
        name: "Cupom de teste",
        quantity: 1,
        unitPrice: 12.9,
        lineTotal: 12.9,
        addons: [{ name: "Adicional de exemplo", price: 2.5 }],
        notes: "Acentuação: ação, coração, ç, ü, €",
      },
      {
        name: "Item duplo",
        quantity: 2,
        unitPrice: 5,
        lineTotal: 10,
      },
    ],
    totals: {
      subtotal: 22.9,
      discount: 2,
      total: 20.9,
    },
    payments: [{ label: "Dinheiro", amount: 20.9 }],
    received: 50,
    change: 29.1,
    footerLines: [
      "Se você recebeu este cupom, a impressora respondeu.",
      "Produzido pela fila print_jobs do iPepper.",
    ],
  };
}

export function renderEscPosPayload(
  data: EscPosReceiptData,
  width: EscPosPaperWidth
): { bytes: Uint8Array; base64: string } {
  const bytes = buildEscPosReceipt(data, width);
  return { bytes, base64: Buffer.from(bytes).toString("base64") };
}

const PRINT_JOB_COLUMNS =
  "id, order_id, station_key, mode, printer_host, printer_port, paper_width, job_type, status, error_message, created_at, printed_at";

export async function loadPrintSettings(
  client: PrintAdminClient,
  establishmentId: string
): Promise<{
  settings: PrintSettings;
  migrationPending: boolean;
  warning: string | null;
}> {
  const { data, error } = await client
    .from("establishments")
    .select("print_settings")
    .eq("id", establishmentId)
    .maybeSingle();

  if (error) {
    const message = error.message ?? "";
    if (/print_settings/i.test(message) && isMissingSchemaError(message)) {
      return {
        settings: normalizePrintSettings(null),
        migrationPending: true,
        warning: PRINT_SETTINGS_MIGRATION_MESSAGE,
      };
    }
    return {
      settings: normalizePrintSettings(null),
      migrationPending: false,
      warning: message || "Falha ao carregar a configuração de impressão.",
    };
  }

  const row = data as unknown as { print_settings?: unknown } | null;
  return {
    settings: normalizePrintSettings(row?.print_settings),
    migrationPending: false,
    warning: null,
  };
}

async function fetchEstablishmentName(
  client: PrintAdminClient,
  establishmentId: string
): Promise<string> {
  const { data } = await client
    .from("establishments")
    .select("name")
    .eq("id", establishmentId)
    .maybeSingle();
  const row = data as unknown as { name?: unknown } | null;
  return readString(row?.name, 120) || "—";
}

interface InsertPrintJobInput {
  establishmentId: string;
  orderId: string | null;
  station: PrintStation;
  settings: PrintSettings;
  jobType: PrintJobType;
  receipt: EscPosReceiptData;
  context?: PrintOrderContext;
}

async function insertPrintJob(
  client: PrintAdminClient,
  input: InsertPrintJobInput
): Promise<{ job: PrintJobSummary | null; warning: string | null }> {
  const payload = renderEscPosPayload(
    input.receipt,
    input.settings.paper_width
  );
  const row: Record<string, unknown> = {
    establishment_id: input.establishmentId,
    order_id: input.orderId,
    station_key: input.station.key,
    mode: input.station.mode,
    printer_host:
      input.station.mode === "browser" ? null : input.station.host || null,
    printer_port: input.station.port,
    paper_width: Number(input.settings.paper_width),
    job_type: input.jobType,
    payload_base64: payload.base64,
    payload: {
      version: 1,
      encoding: "cp858",
      job_type: input.jobType,
      station_key: input.station.key,
      paper_width: input.settings.paper_width,
      receipt: input.receipt,
      context: input.context ?? null,
    },
    status: "pending",
  };

  const { data, error } = await client
    .from("print_jobs")
    .insert(row)
    .select(PRINT_JOB_COLUMNS)
    .single();

  if (error) {
    const message = error.message ?? "Falha ao enfileirar a impressão.";
    return {
      job: null,
      warning:
        /print_jobs/i.test(message) && isMissingSchemaError(message)
          ? PRINT_JOBS_MIGRATION_MESSAGE
          : message,
    };
  }

  return {
    job: (data as unknown as PrintJobSummary | null) ?? null,
    warning: null,
  };
}

export async function listPrintJobs(
  establishmentId: string,
  limit = 25
): Promise<{
  jobs: PrintJobSummary[];
  migrationPending: boolean;
  warning: string | null;
}> {
  const client = createAdminClient();
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const { data, error } = await client
    .from("print_jobs")
    .select(PRINT_JOB_COLUMNS)
    .eq("establishment_id", establishmentId)
    .order("created_at", { ascending: false })
    .limit(safeLimit);

  if (error) {
    const message = error.message ?? "";
    if (/print_jobs/i.test(message) && isMissingSchemaError(message)) {
      return {
        jobs: [],
        migrationPending: true,
        warning: PRINT_JOBS_MIGRATION_MESSAGE,
      };
    }
    return {
      jobs: [],
      migrationPending: false,
      warning: message || "Falha ao listar a fila de impressão.",
    };
  }

  return {
    jobs: (Array.isArray(data) ? data : []) as unknown as PrintJobSummary[],
    migrationPending: false,
    warning: null,
  };
}

/**
 * Enfileira um cupom/ficha para as estações informadas (chaves de
 * `print_settings.stations`). Estações desativadas ou no modo `browser` não
 * geram job — o chamador cai no fallback `window.print()`.
 */
export async function enqueueOrderPrintJobs(options: {
  establishmentId: string;
  orderId: string;
  stationKeys: string[];
  jobType?: "order" | "kitchen";
  context?: unknown;
  /** Evita duplicar o mesmo job (usado nas impressões automáticas). */
  dedupe?: boolean;
}): Promise<EnqueuePrintOutcome> {
  const client = createAdminClient();
  const loaded = await loadPrintSettings(client, options.establishmentId);
  if (loaded.migrationPending) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: loaded.warning,
    };
  }

  const warningParts: string[] = [];
  if (loaded.warning) warningParts.push(loaded.warning);

  const { data: orderData, error: orderError } = await client
    .from("orders")
    .select("*")
    .eq("id", options.orderId)
    .eq("establishment_id", options.establishmentId)
    .maybeSingle();

  if (orderError) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning:
        orderError.message ?? "Falha ao carregar o pedido para impressão.",
    };
  }
  if (!orderData) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: "Pedido não encontrado para impressão.",
      notFound: true,
    };
  }

  const order = orderData as unknown as PrintOrderRow;
  const establishmentName = await fetchEstablishmentName(
    client,
    options.establishmentId
  );
  const jobType = options.jobType === "kitchen" ? "kitchen" : "order";
  const context = normalizePrintOrderContext(options.context);
  const jobs: PrintJobSummary[] = [];
  const uniqueKeys = Array.from(
    new Set(options.stationKeys.map((key) => key.trim()).filter(Boolean))
  );

  for (const key of uniqueKeys) {
    const station = findPrintStation(loaded.settings, key);
    if (!station) {
      warningParts.push(`Setor de impressão "${key}" não configurado.`);
      continue;
    }
    if (!station.enabled) {
      warningParts.push(
        `O setor de impressão "${station.label}" está desativado.`
      );
      continue;
    }
    if (station.mode === "browser") {
      warningParts.push(
        `O setor "${station.label}" está configurado para impressão pelo navegador.`
      );
      continue;
    }

    if (options.dedupe) {
      const { data: existing, error: existingError } = await client
        .from("print_jobs")
        .select("id")
        .eq("establishment_id", options.establishmentId)
        .eq("order_id", options.orderId)
        .eq("station_key", station.key)
        .eq("job_type", jobType)
        .limit(1);
      if (existingError) {
        const message = existingError.message ?? "";
        if (/print_jobs/i.test(message) && isMissingSchemaError(message)) {
          return {
            queued: jobs.length,
            jobs,
            fallback: jobs.length === 0,
            warning: PRINT_JOBS_MIGRATION_MESSAGE,
          };
        }
      } else if (Array.isArray(existing) && existing.length > 0) {
        console.info(
          `[print] Pedido ${options.orderId}: job ${station.key}/${jobType} já existe na fila; duplicidade ignorada.`
        );
        continue;
      }
    }

    const receipt = buildOrderReceiptData(order, {
      establishmentName,
      jobType,
      context,
    });
    const inserted = await insertPrintJob(client, {
      establishmentId: options.establishmentId,
      orderId: options.orderId,
      station,
      settings: loaded.settings,
      jobType,
      receipt,
      context,
    });
    if (inserted.job) jobs.push(inserted.job);
    if (inserted.warning) {
      warningParts.push(inserted.warning);
      break;
    }
  }

  const warning = warningParts.length > 0 ? warningParts.join(" ") : null;
  return {
    queued: jobs.length,
    jobs,
    fallback: jobs.length === 0,
    warning,
  };
}

/**
 * Impressão automática configurada no painel:
 *  - `auto_print_counter` → cupom do cliente (Balcão/Caixa);
 *  - `auto_print_kitchen` → ficha de produção (Cozinha).
 *
 * Sempre best-effort: qualquer falha/migração pendente não interrompe a venda.
 */
export async function enqueueAutoOrderPrintJobs(options: {
  establishmentId: string;
  orderId: string;
  includeCounter?: boolean;
  includeKitchen?: boolean;
  context?: unknown;
}): Promise<EnqueuePrintOutcome> {
  const client = createAdminClient();
  const loaded = await loadPrintSettings(client, options.establishmentId);
  if (loaded.migrationPending) {
    return { queued: 0, jobs: [], fallback: true, warning: loaded.warning };
  }
  if (loaded.warning) {
    return { queued: 0, jobs: [], fallback: true, warning: loaded.warning };
  }

  const settings = loaded.settings;
  const counterStation = findPrintStation(settings, "counter");
  const kitchenStation = findPrintStation(settings, "kitchen");
  const jobs: PrintJobSummary[] = [];
  const warnings: string[] = [];

  if (
    options.includeCounter !== false &&
    settings.auto_print_counter &&
    counterStation?.enabled &&
    counterStation.mode !== "browser"
  ) {
    const result = await enqueueOrderPrintJobs({
      establishmentId: options.establishmentId,
      orderId: options.orderId,
      stationKeys: ["counter"],
      jobType: "order",
      context: options.context,
      dedupe: true,
    });
    jobs.push(...result.jobs);
    if (result.warning) warnings.push(result.warning);
  }

  if (
    options.includeKitchen !== false &&
    settings.auto_print_kitchen &&
    kitchenStation?.enabled &&
    kitchenStation.mode !== "browser"
  ) {
    const result = await enqueueOrderPrintJobs({
      establishmentId: options.establishmentId,
      orderId: options.orderId,
      stationKeys: ["kitchen"],
      jobType: "kitchen",
      context: options.context,
      dedupe: true,
    });
    jobs.push(...result.jobs);
    if (result.warning) warnings.push(result.warning);
  }

  const warning = warnings.length > 0 ? warnings.join(" ") : null;

  // Diagnóstico no log do servidor: toda criação/aceite de pedido passa por
  // aqui, então sem esta linha é impossível saber se a ficha não foi gerada
  // por configuração (setor desligado/`browser`/flag automática) ou por falha.
  if (jobs.length > 0) {
    console.info(
      `[print] Pedido ${options.orderId}: ${jobs.length} job(s) automático(s) enfileirado(s) (${jobs
        .map((job) => `${job.station_key}/${job.job_type}`)
        .join(", ")}).`
    );
  } else if (warning) {
    console.warn(
      `[print] Pedido ${options.orderId}: nenhum job automático enfileirado — ${warning}`
    );
  } else {
    console.info(
      `[print] Pedido ${options.orderId}: nenhum job automático novo (impressão automática desligada, setor desativado/no modo navegador ou job já enfileirado).`
    );
  }

  return {
    queued: jobs.length,
    jobs,
    fallback: jobs.length === 0,
    warning,
  };
}

/** Enfileira o cupom de teste ESC/POS para uma estação configurada. */
export async function enqueueTestPrintJob(options: {
  establishmentId: string;
  stationKey: string;
}): Promise<EnqueuePrintOutcome> {
  const client = createAdminClient();
  const loaded = await loadPrintSettings(client, options.establishmentId);
  if (loaded.migrationPending) {
    return { queued: 0, jobs: [], fallback: true, warning: loaded.warning };
  }
  if (loaded.warning) {
    return { queued: 0, jobs: [], fallback: true, warning: loaded.warning };
  }

  const station = findPrintStation(loaded.settings, options.stationKey);
  if (!station) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: "Setor de impressão não encontrado na configuração.",
    };
  }
  if (!station.enabled) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: `Ative o setor "${station.label}" antes de testar a impressão.`,
    };
  }
  if (station.mode === "browser") {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: `O setor "${station.label}" está no modo navegador; o teste ESC/POS exige rede ou USB.`,
    };
  }

  const establishmentName = await fetchEstablishmentName(
    client,
    options.establishmentId
  );
  const receipt = buildTestReceiptData({
    establishmentName,
    station,
    settings: loaded.settings,
  });
  const inserted = await insertPrintJob(client, {
    establishmentId: options.establishmentId,
    orderId: null,
    station,
    settings: loaded.settings,
    jobType: "test",
    receipt,
  });

  if (!inserted.job) {
    return {
      queued: 0,
      jobs: [],
      fallback: true,
      warning: inserted.warning ?? "Falha ao enfileirar o teste de impressão.",
    };
  }

  return {
    queued: 1,
    jobs: [inserted.job],
    fallback: false,
    warning: null,
  };
}