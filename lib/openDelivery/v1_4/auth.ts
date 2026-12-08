/**
 * Autenticação OAuth2 `client_credentials` (Open Delivery 1.4) — server-only.
 *
 * O PDV emite um `access_token` de curta duração que precisa ir no cabeçalho
 * `Authorization: Bearer` de cada chamada. O token é **cacheado em memória**
 * (por processo) e renovado automaticamente:
 *
 *  - `expires_in` informado pelo PDV → renova ~60 s antes de expirar;
 *  - sem `expires_in` → assume 1 h (padrão do protocolo);
 *  - um `401` no envio do pedido força renovação (`forceRefresh`), cobrindo
 *    revogação/rotação do token no PDV.
 *
 * Chamadas concorrentes reaproveitam a mesma promise (`pending`), evitando uma
 * enxurrada de `/oauth/token` quando vários pedidos saem juntos.
 */

import {
  openDeliveryErrorMessage,
  openDeliveryFieldText,
  requestOpenDelivery,
} from "../http";
import {
  buildOpenDeliveryUrl,
  type OpenDeliveryAuthResult,
  type OpenDeliveryCredentials,
} from "../types";

/** Caminho padrão do endpoint de token no PDV (1.4). */
export const OPEN_DELIVERY_TOKEN_PATH = "/oauth/token";

/** Renovação antecipada em relação ao `expires_in`. */
export const OPEN_DELIVERY_TOKEN_SAFETY_WINDOW_MS = 60_000;

/** Validade assumida quando o PDV não informa `expires_in` (padrão 1 h). */
export const OPEN_DELIVERY_TOKEN_FALLBACK_TTL_MS = 60 * 60 * 1000;

/** User-Agent enviado ao PDV (rastreável no suporte do parceiro). */
export const OPEN_DELIVERY_USER_AGENT = "iPepper-OpenDelivery/1.4";

interface CachedToken {
  accessToken: string;
  /** Epoch (ms) em que o token deixa de ser usado. */
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();
const pendingRequests = new Map<string, Promise<OpenDeliveryAuthResult>>();

/** Chave do cache: trocar URL/cliente/segredo invalida o token. */
function cacheKey(credentials: OpenDeliveryCredentials): string {
  return [
    credentials.baseUrl,
    credentials.clientId,
    credentials.clientSecret,
  ].join("|");
}

/** Limpa o cache (usado quando as credenciais mudam ou no botão de teste). */
export function clearOpenDeliveryTokenCache(
  credentials?: OpenDeliveryCredentials
): void {
  if (!credentials) {
    tokenCache.clear();
    pendingRequests.clear();
    return;
  }
  const key = cacheKey(credentials);
  tokenCache.delete(key);
  pendingRequests.delete(key);
}

/** Converte `expires_in` (número ou string) em milissegundos. */
function parseExpiresIn(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return OPEN_DELIVERY_TOKEN_FALLBACK_TTL_MS;
  }
  return Math.min(parsed * 1000, 24 * 60 * 60 * 1000);
}

/**
 * Executa o POST em `/oauth/token`.
 *
 * O protocolo usa `application/x-www-form-urlencoded`; alguns PDVs só aceitam
 * JSON. Enviamos o formulário (com `Basic` auth) e, se o endpoint recusar o
 * formato, repetimos em JSON sem `Basic` — tolerância que evita suporte manual
 * em cada loja nova.
 */
async function requestAccessToken(
  credentials: OpenDeliveryCredentials,
  timeoutMs: number
): Promise<OpenDeliveryAuthResult> {
  const url = buildOpenDeliveryUrl(credentials.baseUrl, OPEN_DELIVERY_TOKEN_PATH);
  const basic = Buffer.from(
    `${credentials.clientId}:${credentials.clientSecret}`,
    "utf8"
  ).toString("base64");
  const startedAt = Date.now();

  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  });

  let response = await requestOpenDelivery({
    url,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      Authorization: `Basic ${basic}`,
      "User-Agent": OPEN_DELIVERY_USER_AGENT,
    },
    body: form.toString(),
    timeoutMs,
  });

  /** O endpoint recusou o formato (não as credenciais)? */
  const formatRejected =
    response.status === 404 ||
    response.status === 405 ||
    response.status === 415 ||
    (response.status === 400 && !response.json?.error);

  if (formatRejected) {
    response = await requestOpenDelivery({
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": OPEN_DELIVERY_USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
      }),
      timeoutMs,
    });
  }

  const durationMs = Date.now() - startedAt;

  if (!response.ok) {
    return {
      ok: false,
      error: response.error
        ? response.error
        : `${openDeliveryErrorMessage(
            response.json,
            `O PDV recusou a autenticação (HTTP ${response.status ?? "?"}).`
          )} Confira URL da API, Client ID e Client Secret.`,
      httpStatus: response.status,
      durationMs,
    };
  }

  const accessToken =
    openDeliveryFieldText(response.json?.access_token) ??
    openDeliveryFieldText(response.json?.accessToken);

  if (!accessToken) {
    return {
      ok: false,
      error:
        "O PDV respondeu sem `access_token`. Confira se a URL base aponta para a API Open Delivery.",
      httpStatus: response.status,
      durationMs,
    };
  }

  const ttlMs = parseExpiresIn(
    response.json?.expires_in ?? response.json?.expiresIn
  );

  tokenCache.set(cacheKey(credentials), {
    accessToken,
    expiresAt:
      Date.now() + Math.max(ttlMs - OPEN_DELIVERY_TOKEN_SAFETY_WINDOW_MS, 0),
  });

  return {
    ok: true,
    accessToken,
    expiresAt: Date.now() + ttlMs,
    cached: false,
    durationMs,
  };
}

/**
 * Token válido para as credenciais informadas.
 * Reaproveita o cache, deduplica chamadas concorrentes e renova sozinho.
 */
export async function getOpenDeliveryAccessToken(
  credentials: OpenDeliveryCredentials,
  options?: { forceRefresh?: boolean; timeoutMs?: number }
): Promise<OpenDeliveryAuthResult> {
  const timeoutMs = options?.timeoutMs ?? 12_000;
  const key = cacheKey(credentials);

  if (!options?.forceRefresh) {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ok: true,
        accessToken: cached.accessToken,
        expiresAt: cached.expiresAt,
        cached: true,
        durationMs: 0,
      };
    }
  }

  const pending = pendingRequests.get(key);
  if (pending && !options?.forceRefresh) return pending;

  const request = requestAccessToken(credentials, timeoutMs)
    .then((result) => {
      if (!result.ok) tokenCache.delete(key);
      return result;
    })
    .finally(() => {
      pendingRequests.delete(key);
    });

  pendingRequests.set(key, request);
  return request;
}
