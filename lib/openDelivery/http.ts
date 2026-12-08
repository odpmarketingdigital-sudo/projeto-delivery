/**
 * Cliente HTTP mínimo para conversar com o PDV (server-only).
 *
 * Regras desta camada:
 *  - timeout curto (`OPEN_DELIVERY_TIMEOUT_MS`) — o checkout nunca espera o PDV;
 *  - **não** segue redirecionamentos (`redirect: "manual"`), para que um `302`
 *    não leve credenciais a outro host;
 *  - resposta limitada por tamanho (auditoria guarda só um recorte);
 *  - nunca lança: falhas de rede/timeout voltam como `{ ok: false, error }`.
 */

/** Timeout de cada chamada ao PDV. */
export const OPEN_DELIVERY_TIMEOUT_MS = 12_000;

/** Recorte máximo do corpo da resposta salvo no histórico. */
export const OPEN_DELIVERY_MAX_RESPONSE_BYTES = 64 * 1024;

/** Recorte máximo do corpo salvo em `open_delivery_events.error_message`. */
export const OPEN_DELIVERY_MAX_LOG_TEXT = 2_000;

export interface OpenDeliveryHttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface OpenDeliveryHttpResponse {
  /** `true` para 2xx. */
  ok: boolean;
  /** Status HTTP (ou `null` quando nem houve resposta). */
  status: number | null;
  durationMs: number;
  /** Corpo em texto (truncado) — usado em log/auditoria. */
  text: string | null;
  /** Corpo já convertido em objeto (ou `null`). */
  json: Record<string, unknown> | null;
  /** Mensagem de erro de transporte (timeout, DNS, TLS…). */
  error: string | null;
}

/** Objeto plano a partir de `unknown` (sem `any`). */
export function openDeliveryRecord(
  value: unknown
): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Texto de um campo desconhecido, já aparado. */
export function openDeliveryFieldText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Extrai a mensagem de erro do PDV (`error`, `message`, `error.description`,
 * `detail`) para devolver algo útil ao lojista em vez de "HTTP 400".
 */
export function openDeliveryErrorMessage(
  body: Record<string, unknown> | null,
  fallback: string
): string {
  if (!body) return fallback;

  const direct = openDeliveryFieldText(body.message) ?? openDeliveryFieldText(body.detail);
  if (direct) return direct;

  const errorField = body.error;
  const errorText = openDeliveryFieldText(errorField);
  if (errorText) return errorText;

  const errorObject = openDeliveryRecord(errorField);
  if (errorObject) {
    const description =
      openDeliveryFieldText(errorObject.description) ??
      openDeliveryFieldText(errorObject.message) ??
      openDeliveryFieldText(errorObject.code);
    if (description) return description;
  }

  const errors = body.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const [first] = errors;
    const firstRecord = openDeliveryRecord(first);
    const firstText =
      openDeliveryFieldText(first) ??
      (firstRecord
        ? openDeliveryFieldText(firstRecord.message) ??
          openDeliveryFieldText(firstRecord.description)
        : null);
    if (firstText) return firstText;
  }

  return fallback;
}

/** Executa a requisição e devolve resposta normalizada (nunca lança). */
export async function requestOpenDelivery(
  input: OpenDeliveryHttpRequest
): Promise<OpenDeliveryHttpResponse> {
  const timeoutMs = input.timeoutMs ?? OPEN_DELIVERY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(input.url, {
      method: input.method,
      headers: input.headers,
      body: input.body,
      signal: controller.signal,
      cache: "no-store",
      // Um redirect poderia repassar o corpo/credenciais a outro destino.
      redirect: "manual",
    });

    const rawText = await response.text().catch(() => "");
    const limitedText = rawText
      ? truncate(rawText, OPEN_DELIVERY_MAX_RESPONSE_BYTES)
      : null;

    let json: Record<string, unknown> | null = null;
    if (limitedText) {
      try {
        json = openDeliveryRecord(JSON.parse(limitedText) as unknown);
      } catch {
        json = null;
      }
    }

    const durationMs = Date.now() - startedAt;
    const ok = response.status >= 200 && response.status < 300;

    return {
      ok,
      status: response.status,
      durationMs,
      text: limitedText,
      json,
      error: ok
        ? null
        : response.status >= 300 && response.status < 400
          ? `Redirecionamento não permitido (HTTP ${response.status}). Confira a URL da API do PDV.`
          : null,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && /abort/i.test(`${error.name} ${error.message}`));

    return {
      ok: false,
      status: null,
      durationMs,
      text: null,
      json: null,
      error: aborted
        ? `Tempo limite de ${timeoutMs} ms excedido pelo PDV.`
        : error instanceof Error
          ? truncate(error.message, OPEN_DELIVERY_MAX_LOG_TEXT)
          : "Falha de rede ao contatar o PDV.",
    };
  } finally {
    clearTimeout(timer);
  }
}
