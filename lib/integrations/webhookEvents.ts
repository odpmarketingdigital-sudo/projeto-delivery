/**
 * Eventos e utilidades do webhook de pedidos (integração com parceiros de
 * entrega).
 *
 * O módulo é compartilhado pelo painel (client), pelas rotas de API e pelo
 * despachante (server), portanto NÃO importa nada exclusivo de Node — a
 * assinatura HMAC e o envio HTTP ficam em `lib/integrations/webhookDispatcher.ts`.
 *
 * Regras do recurso:
 *  - apenas pedidos de ENTREGA são enviados (`pickup`/retirada é ignorado);
 *  - os eventos assinados pela loja são os três marcos do Kanban: pedido
 *    criado, aceito (foi para `preparando`) e pronto (foi para `entrega`).
 */

/** Eventos suportados, na ordem exibida no painel. */
export const WEBHOOK_EVENTS = [
  "order.created",
  "order.accepted",
  "order.ready",
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Evento usado apenas no disparo de teste (`POST /api/integrations/webhooks/test`). */
export const WEBHOOK_TEST_EVENT = "order.test" as const;

/**
 * Registro local da desconexão manual da integração
 * (`DELETE /api/integrations/webhooks`): fica no histórico de entregas para
 * auditoria, mas nunca é enviado ao parceiro.
 */
export const WEBHOOK_DISCONNECT_EVENT = "integration.disconnected" as const;

/** Eventos habilitados quando a loja ainda não escolheu nenhum. */
export const DEFAULT_WEBHOOK_EVENTS: WebhookEvent[] = [...WEBHOOK_EVENTS];

export interface WebhookEventMeta {
  label: string;
  description: string;
}

/** Rótulos usados no card de configuração do painel. */
export const WEBHOOK_EVENT_META: Record<WebhookEvent, WebhookEventMeta> = {
  "order.created": {
    label: "Pedido recebido",
    description: "Cliente finalizou o checkout e o pedido entrou na fila da loja.",
  },
  "order.accepted": {
    label: "Pedido aceito",
    description: "A loja aceitou o pedido (status alterado para “Preparando”).",
  },
  "order.ready": {
    label: "Pedido pronto",
    description: "O pedido saiu para entrega (status alterado para “Saiu para entrega”).",
  },
};

/** Versão do payload — incrementada em mudanças incompatíveis. */
export const WEBHOOK_PAYLOAD_VERSION = 1 as const;

/** Tamanho máximo aceito para a URL de destino. */
export const WEBHOOK_URL_MAX_LENGTH = 2048;

/** Cabeçalhos enviados em cada requisição. */
export const WEBHOOK_EVENT_HEADER = "X-Ipepper-Event";
export const WEBHOOK_DELIVERY_HEADER = "X-Ipepper-Delivery";
export const WEBHOOK_TIMESTAMP_HEADER = "X-Ipepper-Timestamp";
export const WEBHOOK_SIGNATURE_HEADER = "X-Ipepper-Signature";

/** Prefixo do segredo gerado para assinar os payloads. */
export const WEBHOOK_SECRET_PREFIX = "whsec_";

/** `true` quando a string é um evento suportado. */
export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return (
    typeof value === "string" &&
    (WEBHOOK_EVENTS as readonly string[]).includes(value.trim().toLowerCase())
  );
}

/**
 * Normaliza a lista de eventos (array do jsonb/text[] ou a string `{a,b}` do
 * Postgres) mantendo apenas valores suportados e na ordem canônica.
 */
export function normalizeWebhookEvents(value: unknown): WebhookEvent[] {
  let raw: unknown[] = [];

  if (Array.isArray(value)) {
    raw = value;
  } else if (typeof value === "string" && value.trim()) {
    raw = value
      .trim()
      .replace(/^\{/, "")
      .replace(/\}$/, "")
      .split(",");
  }

  const selected = new Set<WebhookEvent>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (isWebhookEvent(normalized)) selected.add(normalized as WebhookEvent);
  }

  return WEBHOOK_EVENTS.filter((event) => selected.has(event));
}

/**
 * Evento correspondente a uma transição de status do pedido.
 * `null` para status que não geram webhook (`pendente`, `finalizado`,
 * `cancelado`).
 */
export function webhookEventForOrderStatus(
  status: unknown
): WebhookEvent | null {
  if (typeof status !== "string") return null;
  switch (status.trim().toLowerCase()) {
    case "preparando":
      return "order.accepted";
    case "entrega":
      return "order.ready";
    default:
      return null;
  }
}

/** Resultado da validação de uma URL de destino. */
export type WebhookUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string };

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
];

/** Converte um IPv4 textual em octetos (ou `null` se não for IPv4 válido). */
function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** Faixas privadas/reservadas que nunca devem receber webhooks (SSRF). */
function isBlockedIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + documentação
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast/reservado/broadcast
  return false;
}

/** `true` para IPv6 loopback, ULA, link-local e IPv4 mapeado privado. */
function isBlockedIpv6(host: string): boolean {
  if (host === "::" || host === "::1") return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]?:/.test(host)) return true; // fe80::/10

  const mapped = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) {
    const octets = parseIpv4(mapped[1]);
    return octets ? isBlockedIpv4(octets) : true;
  }

  const nat64 = host.match(/^64:ff9b::(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (nat64) {
    const octets = parseIpv4(nat64[1]);
    return octets ? isBlockedIpv4(octets) : true;
  }

  return false;
}

/**
 * Valida/normaliza a URL de destino do webhook.
 *
 * Só aceita `https://` (HTTP em texto claro exporia pedidos, endereço do
 * cliente e o segredo), recusa credenciais embutidas na URL e bloqueia destinos
 * internos (`localhost`, faixas privadas, link-local, IPv6 ULA etc.) para
 * reduzir o risco de SSRF. A resolução DNS acontece depois, no `fetch` — o
 * bloqueio cobre literais de IP e sufixos internos, que são o caso realista de
 * abuso.
 */
export function normalizeWebhookUrl(value: unknown): WebhookUrlValidation {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: "Informe a URL de destino do webhook." };
  }

  const raw = value.trim();
  if (raw.length > WEBHOOK_URL_MAX_LENGTH) {
    return {
      ok: false,
      error: `A URL deve ter no máximo ${WEBHOOK_URL_MAX_LENGTH} caracteres.`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      error: "URL inválida. Exemplo: https://parceiro.com/webhooks/ipepper",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "A URL precisa usar HTTPS (ex.: https://parceiro.com/webhooks).",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Não inclua usuário/senha na URL. Use o segredo de assinatura.",
    };
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "");
  if (!host) {
    return { ok: false, error: "URL inválida: host ausente." };
  }

  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return {
      ok: false,
      error: "Destino interno bloqueado. Use o domínio público do parceiro.",
    };
  }

  if (host.includes(":")) {
    if (isBlockedIpv6(host)) {
      return { ok: false, error: "Endereço IPv6 privado/reservado bloqueado." };
    }
  } else {
    const octets = parseIpv4(host);
    if (octets) {
      if (isBlockedIpv4(octets)) {
        return { ok: false, error: "Endereço IP privado/reservado bloqueado." };
      }
    } else if (!host.includes(".")) {
      return {
        ok: false,
        error: "Use um domínio público (ex.: https://parceiro.com/webhooks).",
      };
    }
  }

  return { ok: true, url: parsed.toString() };
}
