/**
 * Validação do webhook de retorno do PDV (server-only).
 *
 * O PDV precisa provar que o `POST` em `/api/open-delivery/events` veio dele.
 * Aceitamos dois esquemas, porque cada PDV implementa um:
 *
 *  1. **HMAC-SHA256** (preferido): `X-Open-Delivery-Signature: sha256=<hex>`
 *     calculado sobre o corpo bruto — ou sobre `<timestamp>.<corpo bruto>`
 *     quando o PDV manda `X-Open-Delivery-Timestamp` (evita replay).
 *  2. **Token compartilhado**: `X-Open-Delivery-Token: <segredo>`,
 *     `Authorization: Bearer <segredo>` ou `?token=<segredo>` na URL.
 *
 * A comparação é sempre em tempo constante (`timingSafeEqual`). Sem segredo
 * configurado o chamador **não processa** o evento (fail closed) — o painel
 * mostra a URL e o segredo que o lojista deve cadastrar no PDV.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Cabeçalho com a assinatura HMAC do corpo. */
export const OPEN_DELIVERY_SIGNATURE_HEADER = "x-open-delivery-signature";

/** Cabeçalho com o timestamp (epoch em segundos) usado na assinatura. */
export const OPEN_DELIVERY_TIMESTAMP_HEADER = "x-open-delivery-timestamp";

/** Cabeçalho com o segredo compartilhado (PDVs que não assinam). */
export const OPEN_DELIVERY_TOKEN_HEADER = "x-open-delivery-token";

export type OpenDeliverySignatureResult =
  | { ok: true; method: "hmac" | "token" }
  | { ok: false; error: string };

/** Comparação em tempo constante de duas strings. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** `sha256=<hex>` e `<hex>` são equivalentes. */
function normalizeSignature(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith("sha256=") ? trimmed.slice(7) : trimmed;
}

/**
 * Valida a requisição do PDV.
 * Devolve `{ ok: true }` quando a assinatura **ou** o token conferem.
 */
export function verifyOpenDeliveryWebhook(input: {
  secret: string;
  rawBody: string;
  headers: Headers;
  url: URL;
}): OpenDeliverySignatureResult {
  const secret = input.secret.trim();
  if (!secret) {
    return { ok: false, error: "Integração sem segredo de retorno configurado." };
  }

  // 1) Token compartilhado (formas aceitas: header dedicado, Bearer e query).
  const headerToken = input.headers.get(OPEN_DELIVERY_TOKEN_HEADER)?.trim();
  if (headerToken && safeEqual(headerToken, secret)) {
    return { ok: true, method: "token" };
  }

  const authorization = input.headers.get("authorization")?.trim() ?? "";
  if (authorization) {
    const bearer = authorization.replace(/^Bearer\s+/i, "").trim();
    if (bearer && safeEqual(bearer, secret)) return { ok: true, method: "token" };
  }

  const queryToken =
    input.url.searchParams.get("token")?.trim() ??
    input.url.searchParams.get("secret")?.trim();
  if (queryToken && safeEqual(queryToken, secret)) {
    return { ok: true, method: "token" };
  }

  // 2) HMAC-SHA256 do corpo (com ou sem timestamp na frente).
  const signatureHeader = input.headers.get(OPEN_DELIVERY_SIGNATURE_HEADER);
  if (signatureHeader) {
    const received = normalizeSignature(signatureHeader);
    const bodySignature = createHmac("sha256", secret)
      .update(input.rawBody, "utf8")
      .digest("hex");
    if (received && safeEqual(received, bodySignature)) {
      return { ok: true, method: "hmac" };
    }

    const timestamp = input.headers.get(OPEN_DELIVERY_TIMESTAMP_HEADER)?.trim();
    if (timestamp) {
      const stampedSignature = createHmac("sha256", secret)
        .update(`${timestamp}.${input.rawBody}`, "utf8")
        .digest("hex");
      if (received && safeEqual(received, stampedSignature)) {
        return { ok: true, method: "hmac" };
      }
    }

    return {
      ok: false,
      error:
        "Assinatura do webhook inválida. Confira o segredo de retorno cadastrado no PDV.",
    };
  }

  return {
    ok: false,
    error:
      "Requisição sem autenticação. Envie a assinatura (X-Open-Delivery-Signature) ou o token de retorno.",
  };
}
