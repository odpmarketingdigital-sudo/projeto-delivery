/**
 * Cliente HTTP da fila de impressão ESC/POS.
 *
 * As telas de pedidos/PDV tentam primeiro enfileirar um `print_job` (agente
 * local). Se nenhuma estação ESC/POS estiver habilitada, a API responder com
 * `queued: 0`/`fallback: true` e o chamador segue com o `window.print()`
 * existente — o modo de impressão do navegador permanece como fallback.
 */

export interface PrintContextPayload {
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

export interface RequestOrderPrintOptions {
  establishmentId?: string | null;
  orderId: string;
  stationKey?: string;
  jobType?: "order" | "kitchen";
  context?: PrintContextPayload;
}

export interface RequestOrderPrintResult {
  queued: number;
  fallback: boolean;
  warning: string | null;
}

/**
 * Tenta enfileirar a impressão de um pedido. Nunca lança: qualquer falha de
 * rede/API devolve `queued: 0` + `fallback: true` para o navegador imprimir.
 */
export async function requestOrderPrint(
  options: RequestOrderPrintOptions
): Promise<RequestOrderPrintResult> {
  try {
    const body: Record<string, unknown> = {
      order_id: options.orderId,
      station_key: options.stationKey ?? "counter",
      job_type: options.jobType ?? "order",
    };
    if (options.establishmentId) {
      body.establishment_id = options.establishmentId;
    }
    if (options.context) body.context = options.context;

    const res = await fetch("/api/print/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as {
      queued?: unknown;
      fallback?: unknown;
      warning?: unknown;
      error?: unknown;
    };
    if (!res.ok) {
      return {
        queued: 0,
        fallback: true,
        warning:
          typeof data.error === "string"
            ? data.error
            : typeof data.warning === "string"
              ? data.warning
              : null,
      };
    }
    const queued =
      typeof data.queued === "number" && Number.isFinite(data.queued)
        ? Math.max(0, data.queued)
        : 0;
    return {
      queued,
      fallback: queued === 0 || data.fallback === true,
      warning: typeof data.warning === "string" ? data.warning : null,
    };
  } catch {
    return { queued: 0, fallback: true, warning: null };
  }
}
